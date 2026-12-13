// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {OApp, MessagingFee, MessagingReceipt} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";

/**
 * @title LayerZero V2 transport to one fixed counterpart.
 */
abstract contract LayerZeroBase is OApp {
    using OptionsBuilder for bytes;

    /// @dev LayerZero endpoint ID, distinct from an EVM chain ID.
    uint32 public immutable remoteEid;

    /// @dev Exposes the GUID alongside application events in the source transaction.
    event LayerZeroMessageSent(bytes32 indexed guid, uint32 indexed destinationEid);

    /**
     * @dev Pairs this proxy with its counterpart and appoints the initial owner and endpoint delegate.
     * @param _endpoint Local LayerZero V2 endpoint.
     * @param _remoteEid LayerZero endpoint ID of the chain hosting the paired arbitration proxy.
     * @param _remoteProxy Address of the paired Home or Foreign proxy on that chain.
     * @param _delegate Owner and initial delegate for this proxy's LayerZero configuration.
     */
    constructor(
        address _endpoint,
        uint32 _remoteEid,
        address _remoteProxy,
        address _delegate
    ) OApp(_endpoint, _delegate) {
        remoteEid = _remoteEid;
        _setPeer(_remoteEid, bytes32(uint256(uint160(_remoteProxy))));
        _transferOwnership(_delegate);
    }

    /**
     * @dev Prevents replacing the paired arbitration proxy after deployment.
     * Always reverts. Home accepts requests, failures and rulings from Foreign.
     * Foreign accepts acknowledgements and cancellations from Home.
     */
    function setPeer(uint32, bytes32) public pure override {
        revert("Fixed counterpart");
    }

    /**
     * @dev Encodes how the executor should deliver an arbitration message to the paired proxy.
     * @param _gas Gas allocated to the destination proxy's receive call.
     * @param _value Native value for that call. Initial requests deliver the reply budget in BNB.
     * @return LayerZero executor options for the message.
     */
    function _receiveOptions(uint128 _gas, uint128 _value) internal pure returns (bytes memory) {
        return OptionsBuilder.newOptions().addExecutorLzReceiveOption(_gas, _value);
    }

    /**
     * @dev Supplies the amount of native currency that OApp forwards to the endpoint for this send.
     * Foreign retains the arbitration deposit in ETH. Home draws the fee from the request's BNB budget.
     * Each send site checks its funding before calling _sendMessage.
     * @param _nativeFee Quoted delivery fee in the sending chain's native currency.
     * @return Amount to forward with the endpoint call.
     */
    function _payNative(uint256 _nativeFee) internal pure override returns (uint256) {
        return _nativeFee;
    }

    /**
     * @dev Sends to the arbitration proxy configured as the peer for remoteEid.
     * @param _data Encoded arbitration message.
     * @param _options Destination execution gas and native value.
     * @param _nativeFee Native delivery fee covered by the caller or the request's budget.
     * @param _refundAddress Address on the sending chain that receives any endpoint fee refund.
     * @return receipt LayerZero message identifier, nonce and fee charged.
     */
    function _sendMessage(
        bytes memory _data,
        bytes memory _options,
        uint256 _nativeFee,
        address _refundAddress
    ) internal returns (MessagingReceipt memory receipt) {
        receipt = _lzSend(remoteEid, _data, _options, MessagingFee(_nativeFee, 0), _refundAddress);
        emit LayerZeroMessageSent(receipt.guid, remoteEid);
    }
}
