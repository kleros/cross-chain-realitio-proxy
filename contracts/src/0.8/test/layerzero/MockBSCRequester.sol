// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {IForeignArbitrationProxy} from "../../interfaces/IArbitrationProxies.sol";

interface IReplyFunds {
    function withdrawReplyFunds() external;
}

/// @dev Test-only contract requester with rejecting and single-reentry BNB receive modes.
contract MockBSCRequester {
    IForeignArbitrationProxy public immutable foreignProxy;
    IReplyFunds public immutable homeProxy;
    bool public rejectBNB;
    bool public reenter;
    bool public reentryAttempted;
    uint256 public received;
    uint256 public receiveCount;

    constructor(IForeignArbitrationProxy _foreignProxy, IReplyFunds _homeProxy) {
        foreignProxy = _foreignProxy;
        homeProxy = _homeProxy;
    }

    function requestArbitration(bytes32 _questionID, uint256 _maxPrevious) external payable {
        foreignProxy.requestArbitration{value: msg.value}(_questionID, _maxPrevious);
    }

    function setReceiveMode(bool _rejectBNB, bool _reenter) external {
        rejectBNB = _rejectBNB;
        reenter = _reenter;
    }

    function withdrawReplyFunds() external {
        homeProxy.withdrawReplyFunds();
    }

    receive() external payable {
        require(!rejectBNB, "Reject BNB");
        received += msg.value;
        receiveCount++;
        if (reenter) {
            reenter = false;
            reentryAttempted = true;
            homeProxy.withdrawReplyFunds();
        }
    }
}
