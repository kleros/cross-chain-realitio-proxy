// SPDX-License-Identifier: MIT

/**
 *  @authors: [@unknownunknown1]
 *  @reviewers: []
 *  @auditors: []
 *  @bounties: []
 *  @deployments: []
 */

pragma solidity 0.8.25;

import {LayerZeroBase} from "./interfaces/layerzero/LayerZeroBase.sol";
import {MessagingReceipt, Origin} from "@layerzerolabs/oapp-evm/contracts/oapp/OApp.sol";
import {IRealitio} from "./interfaces/IRealitio.sol";
import {IForeignArbitrationProxy, IHomeArbitrationProxy} from "./interfaces/IArbitrationProxies.sol";

/**
 * @title Reality.eth arbitration proxy on BSC using LayerZero V2.
 * @dev Reply delivery is funded by per-request BNB budgets.
 */
contract RealitioHomeProxyBSC is IHomeArbitrationProxy, LayerZeroBase {
    /// @dev The address of the Realitio contract (v2.1+ required). TRUSTED.
    IRealitio public immutable realitio;

    /// @dev Ethereum execution gas for acknowledgement/rejection. Configured at deployment.
    uint128 public immutable replyGasLimit;

    /// @dev Address of the counter-party proxy on the Foreign Chain. TRUSTED.
    /// Note that it needs to be precomputed before deployment by using deployer's address and tx nonce.
    address public immutable foreignProxy;

    /// @dev The chain ID where the foreign proxy is deployed.
    bytes32 public immutable foreignChainId;

    /// @dev Metadata for Realitio interface.
    string public override metadata;

    enum Status {
        None,
        Rejected,
        Notified,
        AwaitingRuling,
        Ruled,
        Finished
    }

    struct Request {
        Status status;
        bytes32 arbitratorAnswer;
    }

    /// @dev Associates an arbitration request with a question ID and a requester address. requests[questionID][requester]
    mapping(bytes32 => mapping(address => Request)) public requests;

    /// @dev Associates a question ID with the requester who succeeded in requesting arbitration. questionIDToRequester[questionID]
    mapping(bytes32 => address) public questionIDToRequester;

    /// @dev Spendable BNB for each question and requester, including donated top-ups. replyBudgets[questionID][requester]
    mapping(bytes32 => mapping(address => uint256)) public replyBudgets;
    /// @dev Unspent BNB available to withdraw on BSC by the Ethereum requester.
    mapping(address => uint256) public withdrawableReplyFunds;

    event ReplyBudgetFunded(
        bytes32 indexed questionID,
        address indexed requester,
        address indexed contributor,
        uint256 amount
    );
    event ReplyBudgetSpent(bytes32 indexed questionID, address indexed requester, uint256 fee, uint256 unused);
    event ReplyFundsWithdrawn(address indexed beneficiary, address indexed recipient, uint256 amount);

    /**
     * @dev OApp authenticates the endpoint and Foreign peer before _lzReceive dispatches a message.
     * The arbitration callbacks are external so both proxies can use their interface selectors.
     * Only the authenticated dispatch in this contract may call them.
     */
    modifier onlyBridge() {
        require(msg.sender == address(this), "Can only be called via bridge");
        _;
    }

    /**
     * @notice Creates an arbitration proxy on the home chain.
     * @param _realitio Realitio contract address.
     * @param _metadata Metadata for Realitio.
     * @param _foreignProxy The address of the proxy. Note that it needs to be precomputed before deployment by using deployer's address and tx nonce.
     * @param _foreignChainId The ID of the chain where the foreign proxy is deployed.
     * @param _endpoint Local LayerZero V2 endpoint.
     * @param _foreignEid Expected Ethereum LayerZero endpoint ID, used for messaging authentication.
     * @param _delegate Administrator of this application's LayerZero endpoint configuration.
     * @param _replyGasLimit Ethereum lzReceive gas for acknowledgement/rejection execution.
     */
    constructor(
        IRealitio _realitio,
        string memory _metadata,
        address _foreignProxy,
        uint256 _foreignChainId,
        address _endpoint,
        uint32 _foreignEid,
        address _delegate,
        uint128 _replyGasLimit
    ) LayerZeroBase(_endpoint, _foreignEid, _foreignProxy, _delegate) {
        require(_replyGasLimit != 0, "Invalid configuration");
        realitio = _realitio;
        metadata = _metadata;
        foreignProxy = _foreignProxy;
        foreignChainId = bytes32(_foreignChainId);
        replyGasLimit = _replyGasLimit;
    }

    /**
     * @dev Receives the requested arbitration for a question. TRUSTED.
     * @param _questionID The ID of the question.
     * @param _requester The address of the user that requested arbitration.
     * @param _maxPrevious The maximum value of the previous bond for the question.
     */
    function receiveArbitrationRequest(
        bytes32 _questionID,
        address _requester,
        uint256 _maxPrevious
    ) external override onlyBridge {
        Request storage request = requests[_questionID][_requester];
        require(request.status == Status.None, "Request already exists");

        try realitio.notifyOfArbitrationRequest(_questionID, _requester, _maxPrevious) {
            request.status = Status.Notified;
            questionIDToRequester[_questionID] = _requester;

            emit RequestNotified(_questionID, _requester, _maxPrevious);
        } catch Error(string memory reason) {
            /*
             * Will fail if:
             *  - The question does not exist.
             *  - The question was not answered yet.
             *  - Another request was already accepted.
             *  - Someone increased the bond on the question to a value > _maxPrevious
             */
            request.status = Status.Rejected;

            emit RequestRejected(_questionID, _requester, _maxPrevious, reason);
        } catch {
            // In case `reject` did not have a reason string or some other error happened
            request.status = Status.Rejected;

            emit RequestRejected(_questionID, _requester, _maxPrevious, "");
        }
    }

    /**
     * @notice Handles arbitration request after it has been notified to Realitio for a given question.
     * @dev Sends the acknowledgement to Foreign. A resend uses the request's current spendable BNB.
     * @param _questionID The ID of the question.
     * @param _requester The address of the user that requested arbitration.
     */
    function handleNotifiedRequest(bytes32 _questionID, address _requester) external override {
        Request storage request = requests[_questionID][_requester];
        require(request.status == Status.Notified || request.status == Status.AwaitingRuling, "Invalid request status");

        request.status = Status.AwaitingRuling;

        bytes4 selector = IForeignArbitrationProxy.receiveArbitrationAcknowledgement.selector;
        bytes memory data = abi.encodeWithSelector(selector, _questionID, _requester);
        _sendReply(_questionID, _requester, data);

        emit RequestAcknowledged(_questionID, _requester);
    }

    /**
     * @notice Handles arbitration request after it has been rejected.
     * @dev Sends the cancellation to Foreign using this request's BNB budget.
     * Reasons why the request might be rejected:
     *  - The question does not exist
     *  - The question was not answered yet
     *  - The question bond value changed while the arbitration was being requested
     *  - Another request was already accepted
     * @param _questionID The ID of the question.
     * @param _requester The address of the user that requested arbitration.
     */
    function handleRejectedRequest(bytes32 _questionID, address _requester) external override {
        Request storage request = requests[_questionID][_requester];
        require(request.status == Status.Rejected, "Invalid request status");

        // Reset the rejected request; _sendReply closes its BNB budget and credits the unused remainder.
        request.status = Status.None;

        bytes4 selector = IForeignArbitrationProxy.receiveArbitrationCancelation.selector;
        bytes memory data = abi.encodeWithSelector(selector, _questionID, _requester);
        _sendReply(_questionID, _requester, data);

        emit RequestCanceled(_questionID, _requester);
    }

    /**
     * @notice Receives a failed attempt to request arbitration. TRUSTED.
     * @dev Currently this can happen only if the arbitration cost increased.
     * @param _questionID The ID of the question.
     * @param _requester The address of the user that requested arbitration.
     */
    function receiveArbitrationFailure(bytes32 _questionID, address _requester) external override onlyBridge {
        Request storage request = requests[_questionID][_requester];
        require(request.status == Status.AwaitingRuling, "Invalid request status");

        request.status = Status.None;
        _releaseReplyBudget(_questionID, _requester);

        realitio.cancelArbitration(_questionID);

        emit ArbitrationFailed(_questionID, _requester);
    }

    /**
     * @notice Receives an answer to a specified question. TRUSTED.
     * @param _questionID The ID of the question.
     * @param _answer The answer from the arbitrator.
     */
    function receiveArbitrationAnswer(bytes32 _questionID, bytes32 _answer) external override onlyBridge {
        address requester = questionIDToRequester[_questionID];
        Request storage request = requests[_questionID][requester];
        require(request.status == Status.AwaitingRuling, "Invalid request status");

        request.status = Status.Ruled;
        request.arbitratorAnswer = _answer;
        _releaseReplyBudget(_questionID, requester);

        emit ArbitratorAnswered(_questionID, _answer);
    }

    /**
     * @notice Reports the answer provided by the arbitrator to a specified question.
     * @dev The Realitio contract validates the input parameters passed to this method,
     * so making this publicly accessible is safe.
     * @param _questionID The ID of the question.
     * @param _lastHistoryHash The history hash given with the last answer to the question in the Realitio contract.
     * @param _lastAnswerOrCommitmentID The last answer given, or its commitment ID if it was a commitment,
     * to the question in the Realitio contract.
     * @param _lastAnswerer The last answerer to the question in the Realitio contract.
     */
    function reportArbitrationAnswer(
        bytes32 _questionID,
        bytes32 _lastHistoryHash,
        bytes32 _lastAnswerOrCommitmentID,
        address _lastAnswerer
    ) external {
        address requester = questionIDToRequester[_questionID];
        Request storage request = requests[_questionID][requester];
        require(request.status == Status.Ruled, "Arbitrator has not ruled yet");

        request.status = Status.Finished;

        realitio.assignWinnerAndSubmitAnswerByArbitrator(
            _questionID,
            request.arbitratorAnswer,
            requester,
            _lastHistoryHash,
            _lastAnswerOrCommitmentID,
            _lastAnswerer
        );

        emit ArbitrationFinished(_questionID);
    }

    /**
     * @notice Donate BNB to fund an acknowledgement, acknowledgement resend, or rejection.
     * @dev Unused contributions belong to the requester.
     * @param _questionID Reality.eth question ID.
     * @param _requester Ethereum address that requested arbitration.
     */
    function topUpReplyBudget(bytes32 _questionID, address _requester) external payable {
        Status status = requests[_questionID][_requester].status;
        require(
            status == Status.Notified || status == Status.Rejected || status == Status.AwaitingRuling,
            "Invalid request status"
        );

        if (msg.value == 0) return;
        replyBudgets[_questionID][_requester] += msg.value;
        emit ReplyBudgetFunded(_questionID, _requester, msg.sender, msg.value);
    }

    /**
     * @notice Withdraw your unused reply funds in BNB on BSC.
     * @dev The caller on BSC must have the same address as the requester on Ethereum.
     * An Ethereum smart wallet that cannot call from that address on BSC cannot claim its surplus.
     */
    function withdrawReplyFunds() external {
        uint256 amount = withdrawableReplyFunds[msg.sender];
        if (amount == 0) return;
        withdrawableReplyFunds[msg.sender] = 0;
        (bool success, ) = payable(msg.sender).call{value: amount}("");
        require(success, "BNB withdrawal failed");
        emit ReplyFundsWithdrawn(msg.sender, msg.sender, amount);
    }

    /**
     * @notice Quote the BNB delivery fee for this request's acknowledgement, resend, or cancellation.
     * @param _questionID Reality.eth question ID.
     * @param _requester Ethereum address that requested arbitration.
     * @return Current native delivery fee in wei of BNB.
     */
    function quoteReply(bytes32 _questionID, address _requester) external view returns (uint256) {
        Status status = requests[_questionID][_requester].status;
        require(
            status == Status.Notified || status == Status.Rejected || status == Status.AwaitingRuling,
            "Invalid request status"
        );
        bytes4 selector = status == Status.Rejected
            ? IForeignArbitrationProxy.receiveArbitrationCancelation.selector
            : IForeignArbitrationProxy.receiveArbitrationAcknowledgement.selector;
        return
            _quote(
                remoteEid,
                abi.encodeWithSelector(selector, _questionID, _requester),
                _receiveOptions(replyGasLimit, 0),
                false
            ).nativeFee;
    }

    /// @dev Reply fee refunds are accounted for using the endpoint send receipt.
    receive() external payable {
        require(msg.sender == address(endpoint), "Only endpoint refund");
    }

    /* Internal */

    /**
     * @notice Release a top-up still awaiting a resend when the ruling or failure arrives first.
     * @param _questionID Reality.eth question ID.
     * @param _requester Ethereum address that requested arbitration.
     */
    function _releaseReplyBudget(bytes32 _questionID, address _requester) internal {
        uint256 amount = replyBudgets[_questionID][_requester];
        if (amount == 0) return;
        delete replyBudgets[_questionID][_requester];
        withdrawableReplyFunds[_requester] += amount;
    }

    function _sendReply(bytes32 _questionID, address _requester, bytes memory _data) internal {
        bytes memory options = _receiveOptions(replyGasLimit, 0);
        uint256 fee = _quote(remoteEid, _data, options, false).nativeFee;
        uint256 amount = replyBudgets[_questionID][_requester];
        require(amount >= fee, "Top up reply budget");

        delete replyBudgets[_questionID][_requester];
        MessagingReceipt memory receipt = _sendMessage(_data, options, fee, address(this));
        require(receipt.fee.nativeFee <= fee, "Unexpected reply fee");
        uint256 unused = amount - receipt.fee.nativeFee;
        withdrawableReplyFunds[_requester] += unused;
        emit ReplyBudgetSpent(_questionID, _requester, receipt.fee.nativeFee, unused);
    }

    /**
     * @notice Dispatches an authenticated request, failure or ruling from the Ethereum Foreign proxy.
     * - _origin The origin information containing the source endpoint and sender address. Not used by this contract.
     * - _guid The unique identifier for the received LayerZero message. Not used by this contract.
     * @param _message The payload of the received message.
     * - _executor The address of the executor for the received message. Not used by this contract.
     * - _extraData Additional arbitrary data provided by the corresponding executor. Not used by this contract.
     */
    function _lzReceive(
        Origin calldata /*_origin*/,
        bytes32 /*_guid*/,
        bytes calldata _message,
        address /*_executor*/,
        bytes calldata /*_extraData*/
    ) internal override {
        bytes4 selector = bytes4(_message[:4]);
        if (selector == IHomeArbitrationProxy.receiveArbitrationRequest.selector) {
            (bytes32 questionID, address requester, uint256 maxPrevious, uint128 expectedReplyBudget) = abi.decode(
                _message[4:],
                (bytes32, address, uint256, uint128)
            );
            require(msg.value >= expectedReplyBudget, "Reply budget not delivered");

            replyBudgets[questionID][requester] += msg.value;

            if (msg.value != 0) emit ReplyBudgetFunded(questionID, requester, foreignProxy, msg.value);
            this.receiveArbitrationRequest(questionID, requester, maxPrevious);
        } else if (selector == IHomeArbitrationProxy.receiveArbitrationFailure.selector) {
            (bytes32 questionID, address requester) = abi.decode(_message[4:], (bytes32, address));
            this.receiveArbitrationFailure(questionID, requester);
        } else if (selector == IHomeArbitrationProxy.receiveArbitrationAnswer.selector) {
            (bytes32 questionID, bytes32 answer) = abi.decode(_message[4:], (bytes32, bytes32));
            this.receiveArbitrationAnswer(questionID, answer);
        } else {
            revert("Unsupported Home message");
        }
    }
}
