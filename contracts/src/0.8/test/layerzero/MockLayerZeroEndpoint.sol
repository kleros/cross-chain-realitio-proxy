// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {MessagingParams, MessagingFee, MessagingReceipt, Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {ILayerZeroReceiver} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroReceiver.sol";
import {ExecutorOptions} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/libs/ExecutorOptions.sol";

/**
 * @dev Test-only partial endpoint with a flat fee and explicitly delayed delivery.
 * The delivery caller supplies destination native value; no currency conversion,
 * verification, executor or execution-gas simulation is performed.
 */
contract MockLayerZeroEndpoint {
    struct Message {
        uint32 dstEid;
        address sender;
        bytes32 receiver;
        bytes data;
        bytes options;
        bytes32 guid;
        uint128 receiveValue;
        bool delivered;
    }

    uint32 public immutable eid;
    uint256 public fee;
    uint256 public feeRefund;
    bytes32 private expectedQuoteHash;
    mapping(address => address) public delegates;
    mapping(uint32 => address) public remoteEndpoints;
    Message[] public messages;

    constructor(uint32 _eid, uint256 _fee) {
        eid = _eid;
        fee = _fee;
    }

    function setDelegate(address _delegate) external {
        delegates[msg.sender] = _delegate;
    }

    function setRemoteEndpoint(uint32 _eid, address _endpoint) external {
        remoteEndpoints[_eid] = _endpoint;
    }

    function setFee(uint256 _fee) external {
        fee = _fee;
    }

    function setFeeRefund(uint256 _feeRefund) external {
        require(_feeRefund <= fee, "Refund exceeds quote");
        feeRefund = _feeRefund;
    }

    // Optional strict quote expectation, independent of the fee returned or the later send.
    function setExpectedQuote(MessagingParams calldata _params, address _sender) external {
        expectedQuoteHash = keccak256(abi.encode(_params, _sender));
    }

    function quote(MessagingParams calldata _params, address _sender) external view returns (MessagingFee memory) {
        require(
            expectedQuoteHash == bytes32(0) || expectedQuoteHash == keccak256(abi.encode(_params, _sender)),
            "Unexpected quote inputs"
        );
        return MessagingFee(fee, 0);
    }

    function send(
        MessagingParams calldata _params,
        address _refundAddress
    ) external payable returns (MessagingReceipt memory receipt) {
        require(!_params.payInLzToken, "Native fees only");
        uint256 chargedFee = fee - feeRefund;
        require(msg.value >= chargedFee, "Insufficient fee");
        // The proxies use one type-3 lzReceive option: header (6 bytes), gas, optional value.
        require(
            (_params.options.length == 22 || _params.options.length == 38) &&
                bytes2(_params.options[:2]) == hex"0003" &&
                _params.options[2] == hex"01" &&
                uint16(bytes2(_params.options[3:5])) == _params.options.length - 5 &&
                _params.options[5] == hex"01",
            "Unsupported options"
        );
        (, uint128 receiveValue) = ExecutorOptions.decodeLzReceiveOption(_params.options[6:]);
        uint64 nonce = uint64(messages.length + 1);
        bytes32 guid = keccak256(abi.encode(address(this), nonce, msg.sender, _params.dstEid, _params.receiver));
        messages.push(
            Message(
                _params.dstEid,
                msg.sender,
                _params.receiver,
                _params.message,
                _params.options,
                guid,
                receiveValue,
                false
            )
        );
        receipt = MessagingReceipt(guid, nonce, MessagingFee(chargedFee, 0));
        if (msg.value > chargedFee) {
            (bool success, ) = payable(_refundAddress).call{value: msg.value - chargedFee}("");
            require(success, "Refund failed");
        }
    }

    function messageCount() external view returns (uint256) {
        return messages.length;
    }

    function deliver(uint256 _messageID) external payable {
        Message storage message = messages[_messageID];
        require(!message.delivered, "Message already delivered");
        // The real endpoint lets a delivery caller choose msg.value. Home must enforce its own minimum.
        address remoteEndpoint = remoteEndpoints[message.dstEid];
        require(remoteEndpoint != address(0), "Unknown endpoint");
        // A failed receive rolls this flag back, allowing the same packet to be retried.
        message.delivered = true;
        MockLayerZeroEndpoint(remoteEndpoint).receiveMessage{value: msg.value}(
            Origin(eid, bytes32(uint256(uint160(message.sender))), uint64(_messageID + 1)),
            address(uint160(uint256(message.receiver))),
            message.guid,
            message.data
        );
    }

    function receiveMessage(
        Origin calldata _origin,
        address _receiver,
        bytes32 _guid,
        bytes calldata _message
    ) external payable {
        require(msg.sender == remoteEndpoints[_origin.srcEid], "Only remote endpoint");
        ILayerZeroReceiver(_receiver).lzReceive{value: msg.value}(_origin, _guid, _message, msg.sender, "");
    }
}
