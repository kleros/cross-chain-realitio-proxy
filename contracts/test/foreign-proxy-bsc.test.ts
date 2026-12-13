import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { toBigInt, ZeroAddress, zeroPadValue, toBeHex } from "ethers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import {
  AutoAppealableArbitrator,
  RealitioForeignProxyBSC,
  RealitioHomeProxyBSC,
  MockRealitio,
  MockLayerZeroEndpoint,
} from "../typechain-types";
import type { MessagingParamsStruct } from "../typechain-types/src/0.8/test/layerzero/MockLayerZeroEndpoint";

const arbitratorExtraData = "0x85";
const arbitrationCost = 1000;
const initialBond = 2000;
const appealCost = 5000;
const questionID = zeroPadValue(toBeHex(0), 32);
const answer = zeroPadValue(toBeHex(11), 32);
const arbitrationID = 0;

const appealTimeOut = 180;
const winnerMultiplier = 3000;
const loserMultiplier = 7000;
const loserAppealPeriodMultiplier = 5000;
const gasPrice = toBigInt(80000000n);
const MAX_ANSWER = "115792089237316195423570985008687907853269984665640564039457584007913129639935";
const maxPrevious = 2001;

const metaEvidence = "ipfs/X";
const metadata = '{"tos":"ipfs://Y","foreignProxy":true}';
const homeChainId = 56;
const foreignChainId = 1;
const homeEid = 30102;
const foreignEid = 30101;
const gasLimit = 1500000;
const replyGasLimit = 1500000;
const replyBudget = 200;
const bridgeFee = 100;
const replyFee = 100;
const totalCost = arbitrationCost + bridgeFee;
const oneETH = ethers.parseEther("1");
const ZERO_HASH = zeroPadValue(toBeHex(0), 32);

let arbitrator: AutoAppealableArbitrator;
let homeProxy: RealitioHomeProxyBSC;
let foreignProxy: RealitioForeignProxyBSC;
let homeEndpoint: MockLayerZeroEndpoint;
let foreignEndpoint: MockLayerZeroEndpoint;
let realitio: MockRealitio;

let governor: HardhatEthersSigner;
let requester: HardhatEthersSigner;
let crowdfunder1: HardhatEthersSigner;
let crowdfunder2: HardhatEthersSigner;
let answerer: HardhatEthersSigner;
let other: HardhatEthersSigner;

describe("Cross-chain arbitration with appeals (BSC)", () => {
  beforeEach("initialize the contract", async function () {
    [governor, requester, crowdfunder1, crowdfunder2, answerer, other] = await ethers.getSigners();
    ({ homeEndpoint, foreignEndpoint, arbitrator, realitio, foreignProxy, homeProxy } =
      await deployContracts(governor));

    // Create disputes so the index in tests will not be a default value.
    await arbitrator.connect(other).createDispute(42, arbitratorExtraData, { value: arbitrationCost });
    await arbitrator.connect(other).createDispute(4, arbitratorExtraData, { value: arbitrationCost });

    await realitio.setArbitrator(arbitrator.target);
    await realitio.connect(requester).askQuestion("text");
    await realitio.connect(answerer).submitAnswer(questionID, answer, initialBond, { value: initialBond });
  });

  it("Should correctly set the initial values", async () => {
    expect(await foreignProxy.endpoint()).to.equal(foreignEndpoint.target);
    expect(await homeProxy.endpoint()).to.equal(homeEndpoint.target);
    expect(await foreignProxy.arbitrator()).to.equal(arbitrator.target);
    expect(await foreignProxy.arbitratorExtraData()).to.equal(arbitratorExtraData);
    expect(await foreignProxy.homeProxy()).to.equal(homeProxy.target);
    expect(await foreignProxy.homeChainId()).to.equal(zeroPadValue(toBeHex(homeChainId), 32));
    expect(await foreignProxy.wNative()).to.equal(other);
    expect(await homeProxy.realitio()).to.equal(realitio.target);
    expect(await homeProxy.foreignProxy()).to.equal(foreignProxy.target);
    expect(await homeProxy.foreignChainId()).to.equal(zeroPadValue(toBeHex(foreignChainId), 32));
    expect(await homeProxy.metadata()).to.equal(metadata);
    expect(await foreignProxy.remoteEid()).to.equal(homeEid);
    expect(await homeProxy.remoteEid()).to.equal(foreignEid);
    expect(await foreignProxy.peers(homeEid)).to.equal(zeroPadValue(homeProxy.target as string, 32));
    expect(await homeProxy.peers(foreignEid)).to.equal(zeroPadValue(foreignProxy.target as string, 32));
    expect(await foreignProxy.gasLimit()).to.equal(gasLimit);
    expect(await foreignProxy.replyBudget()).to.equal(replyBudget);
    expect(await homeProxy.replyGasLimit()).to.equal(replyGasLimit);
    expect(await foreignProxy.owner()).to.equal(governor);
    expect(await homeProxy.owner()).to.equal(governor);
    expect(await foreignEndpoint.delegates(foreignProxy.target)).to.equal(governor);
    expect(await homeEndpoint.delegates(homeProxy.target)).to.equal(governor);

    // 0 - winner, 1 - loser, 2 - loserAppealPeriod.
    const multipliers = await foreignProxy.getMultipliers();
    expect(multipliers[0]).to.equal(3000);
    expect(multipliers[1]).to.equal(7000);
    expect(multipliers[2]).to.equal(5000);
    expect(multipliers[3]).to.equal(10000);
  });

  it("Should set correct values when requesting arbitration and fire the event", async () => {
    await expect(homeProxy.quoteReply(questionID, requester.address)).to.be.revertedWith("Invalid request status");
    await expect(
      foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost - 1 })
    ).to.be.revertedWith("Deposit value too low");

    const expectedRequest = messagingParams(
      homeEid,
      homeProxy.target as string,
      requestPayload(questionID, requester.address, maxPrevious),
      gasLimit,
      replyBudget
    );
    await foreignEndpoint.setExpectedQuote(
      { ...expectedRequest, message: requestPayload(questionID, requester.address, 0) },
      foreignProxy.target
    );
    expect(await foreignProxy.connect(requester).getDisputeFee(questionID)).to.equal(totalCost);
    await foreignEndpoint.setExpectedQuote(expectedRequest, foreignProxy.target);
    expect(await foreignProxy.quoteRequestArbitration(questionID, requester.address, maxPrevious)).to.equal(totalCost);
    await expect(foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost }))
      .to.emit(foreignProxy, "ArbitrationRequested")
      .withArgs(questionID, requester.address, maxPrevious);

    const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
    expect(arbitration[0]).to.equal(1, "Incorrect status of the arbitration after creating a request");
    expect(arbitration[1]).to.equal(arbitrationCost, "Deposit value stored incorrectly");
    expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(0, "Delivery should be asynchronous");
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
    expect(await ethers.provider.getBalance(foreignProxy.target)).to.equal(arbitrationCost);
    expect(await ethers.provider.getBalance(foreignEndpoint.target)).to.equal(bridgeFee);

    const message = await foreignEndpoint.messages(0);
    expect(message.dstEid).to.equal(homeEid);
    expect(message.receiver).to.equal(zeroPadValue(homeProxy.target as string, 32));
    expect(message.data).to.equal(expectedRequest.message);
    expect(message.options).to.equal(expectedRequest.options);
    expect(message.receiveValue).to.equal(replyBudget);

    await expect(deliverToHome(0))
      .to.emit(realitio, "MockNotifyOfArbitrationRequest")
      .withArgs(questionID, requester.address)
      .to.emit(homeProxy, "RequestNotified")
      .withArgs(questionID, requester.address, maxPrevious)
      .to.emit(homeProxy, "ReplyBudgetFunded")
      .withArgs(questionID, requester.address, foreignProxy.target, replyBudget);
    const request = await homeProxy.requests(questionID, requester.address);
    expect(request[0]).to.equal(2, "Incorrect status of the request in HomeProxy");
    expect(request[1]).to.equal(ZERO_HASH, "Answer should be empty");
    expect(await homeProxy.questionIDToRequester(questionID)).to.equal(requester.address);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
    expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(replyBudget);
  });

  it("Should set correct values when requesting arbitration with custom parameters and fire the event", async () => {
    const customGasLimit = 750000;
    await expect(
      foreignProxy.connect(requester).requestArbitrationCustomParameters(questionID, maxPrevious, customGasLimit, {
        value: totalCost - 1,
      })
    ).to.be.revertedWith("Deposit value too low");
    await expect(
      foreignProxy.connect(requester).requestArbitrationCustomParameters(questionID, maxPrevious, customGasLimit, {
        value: totalCost,
      })
    )
      .to.emit(foreignProxy, "ArbitrationRequested")
      .withArgs(questionID, requester.address, maxPrevious);

    const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
    expect(arbitration[0]).to.equal(1, "Incorrect status of the arbitration after creating a request");
    expect(arbitration[1]).to.equal(arbitrationCost, "Deposit value stored incorrectly");
    expect((await foreignEndpoint.messages(0)).options).to.equal(receiveOptions(customGasLimit, replyBudget));
    await expect(deliverToHome(0))
      .to.emit(homeProxy, "RequestNotified")
      .withArgs(questionID, requester.address, maxPrevious);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
  });

  it("Should not allow to request arbitration 2nd time", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await expect(
      foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost })
    ).to.be.revertedWith("Arbitration already requested");
    await expect(
      foreignProxy
        .connect(requester)
        .requestArbitrationCustomParameters(questionID, maxPrevious, gasLimit, { value: totalCost })
    ).to.be.revertedWith("Arbitration already requested");
    expect(await foreignEndpoint.messageCount()).to.equal(1);
  });

  it("Check home proxy permissions", async () => {
    await expect(homeProxy.receiveArbitrationRequest(questionID, requester.address, maxPrevious)).to.be.revertedWith(
      "Can only be called via bridge"
    );
    await expect(homeProxy.receiveArbitrationFailure(questionID, requester.address)).to.be.revertedWith(
      "Can only be called via bridge"
    );
    await expect(homeProxy.receiveArbitrationAnswer(questionID, answer)).to.be.revertedWith(
      "Can only be called via bridge"
    );
    await expect(
      homeProxy
        .connect(other)
        .lzReceive({ srcEid: foreignEid, sender: ZERO_HASH, nonce: 1 }, ZERO_HASH, "0x", other.address, "0x")
    )
      .to.be.revertedWithCustomError(homeProxy, "OnlyEndpoint")
      .withArgs(other.address);
    await expect(other.sendTransaction({ to: homeProxy.target, value: 1 })).to.be.revertedWith("Only endpoint refund");
  });

  it("Check foreign proxy permissions", async () => {
    await expect(foreignProxy.receiveArbitrationAcknowledgement(questionID, requester.address)).to.be.revertedWith(
      "Can only be called via bridge"
    );
    await expect(foreignProxy.receiveArbitrationCancelation(questionID, requester.address)).to.be.revertedWith(
      "Can only be called via bridge"
    );
    await expect(foreignProxy.rule(2, 8)).to.be.revertedWith("Only arbitrator allowed");
    await expect(
      foreignProxy
        .connect(other)
        .lzReceive({ srcEid: homeEid, sender: ZERO_HASH, nonce: 1 }, ZERO_HASH, "0x", other.address, "0x")
    )
      .to.be.revertedWithCustomError(foreignProxy, "OnlyEndpoint")
      .withArgs(other.address);
  });

  it("Should keep peers fixed and only allow the owner to change the endpoint delegate", async () => {
    for (const [proxy, endpoint, remoteEid] of [
      [homeProxy, homeEndpoint, foreignEid],
      [foreignProxy, foreignEndpoint, homeEid],
    ] as const) {
      await expect(proxy.setPeer(remoteEid, ZERO_HASH)).to.be.revertedWith("Fixed counterpart");
      await expect(proxy.connect(other).setPeer(remoteEid, ZERO_HASH)).to.be.revertedWith("Fixed counterpart");
      await expect(proxy.connect(other).setDelegate(other.address)).to.be.revertedWith(
        "Ownable: caller is not the owner"
      );
      await proxy.setDelegate(other.address);
      expect(await endpoint.delegates(proxy.target)).to.equal(other.address);
      expect(await proxy.owner()).to.equal(governor);
    }
  });

  it("Should not allow to receive a message from an incorrect peer", async () => {
    for (const [endpoint, proxy, dstEid, srcEid] of [
      [foreignEndpoint, homeProxy, homeEid, foreignEid],
      [homeEndpoint, foreignProxy, foreignEid, homeEid],
    ] as const) {
      await endpoint.connect(other).send(
        {
          dstEid,
          receiver: zeroPadValue(proxy.target as string, 32),
          message: "0x",
          options: receiveOptions(gasLimit),
          payInLzToken: false,
        },
        other.address,
        { value: bridgeFee }
      );
      await expect(endpoint.deliver(0))
        .to.be.revertedWithCustomError(proxy, "OnlyPeer")
        .withArgs(srcEid, zeroPadValue(other.address, 32));
      expect((await endpoint.messages(0)).delivered).to.equal(false);
    }
  });

  it("Should not be able to process the same packet twice", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await expect(foreignEndpoint.deliver(0, { value: replyBudget - 1 })).to.be.revertedWith(
      "Reply budget not delivered"
    );
    expect((await foreignEndpoint.messages(0)).delivered).to.equal(false);
    expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(0);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
    expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(0);

    const deliveredBudget = replyBudget + 50;
    await expect(foreignEndpoint.deliver(0, { value: deliveredBudget }))
      .to.emit(homeProxy, "ReplyBudgetFunded")
      .withArgs(questionID, requester.address, foreignProxy.target, deliveredBudget);
    await expect(deliverToHome(0)).to.be.revertedWith("Message already delivered");
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(deliveredBudget);
    expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(deliveredBudget);

    await homeProxy.handleNotifiedRequest(questionID, requester.address);
    await deliverToForeign(0);
    await expect(deliverToForeign(0)).to.be.revertedWith("Message already delivered");
    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(1);
    expect((await foreignProxy.arbitrationRequests(arbitrationID, requester.address))[2]).to.equal(2);
    const surplus = deliveredBudget - replyFee;
    expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(surplus);
    await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(requester, surplus);
    expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(0);
  });

  it("Should not allow to handle request before the packet is delivered", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await expect(homeProxy.handleNotifiedRequest(questionID, requester.address)).to.be.revertedWith(
      "Invalid request status"
    );
    await expect(homeProxy.handleRejectedRequest(questionID, requester.address)).to.be.revertedWith(
      "Invalid request status"
    );
  });

  it("Should set correct values when acknowledging arbitration and create a dispute", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: oneETH }); // Deliberately overpay.
    await deliverToHome();
    const oldBalance = await getBalance(requester);
    const expectedReply = messagingParams(
      foreignEid,
      foreignProxy.target as string,
      foreignProxy.interface.encodeFunctionData("receiveArbitrationAcknowledgement", [questionID, requester.address]),
      replyGasLimit
    );
    await homeEndpoint.setExpectedQuote(expectedReply, homeProxy.target);
    expect(await homeProxy.quoteReply(questionID, requester.address)).to.equal(replyFee);
    // The endpoint charges less than its quote and returns the difference to Home.
    const feeRefund = 20;
    const chargedFee = replyFee - feeRefund;
    const surplus = replyBudget - chargedFee;
    await homeEndpoint.setFeeRefund(feeRefund);
    await expect(homeProxy.connect(other).handleNotifiedRequest(questionID, requester.address))
      .to.emit(homeProxy, "RequestAcknowledged")
      .withArgs(questionID, requester.address)
      .to.emit(homeProxy, "ReplyBudgetSpent")
      .withArgs(questionID, requester.address, chargedFee, surplus);
    expect((await foreignProxy.arbitrationRequests(arbitrationID, requester.address))[0]).to.equal(1);
    expect((await homeEndpoint.messages(0)).options).to.equal(expectedReply.options);
    expect((await homeEndpoint.messages(0)).data).to.equal(expectedReply.message);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
    expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(surplus);
    expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(surplus);
    expect(await ethers.provider.getBalance(homeEndpoint.target)).to.equal(chargedFee);

    await expect(deliverToForeign())
      .to.emit(arbitrator, "DisputeCreation")
      .withArgs(2, foreignProxy.target)
      .to.emit(foreignProxy, "ArbitrationCreated")
      .withArgs(questionID, requester.address, 2)
      .to.emit(foreignProxy, "Dispute")
      .withArgs(arbitrator.target, 2, 0, arbitrationID);

    const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
    expect(arbitration[0]).to.equal(2, "Incorrect status of the arbitration after acknowledging arbitration");
    expect(arbitration[1]).to.equal(0, "Deposit value should be empty");
    expect(arbitration[2]).to.equal(2, "Incorrect dispute ID");
    const disputeData = await foreignProxy.disputeIDToDisputeDetails(2);
    expect(disputeData[0]).to.equal(arbitrationID, "Incorrect arbitration ID in disputeData");
    expect(disputeData[1]).to.equal(requester.address, "Incorrect requester address in disputeData");
    expect(await foreignProxy.arbitrationIDToRequester(arbitrationID)).to.equal(requester.address);
    expect(await foreignProxy.arbitrationIDToDisputeExists(arbitrationID)).to.equal(true);
    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(1);
    expect(await foreignProxy.externalIDtoLocalID(2)).to.equal(arbitrationID);
    expect(await foreignProxy.arbitrationCreatedBlock(2)).to.be.greaterThan(0);
    const dispute = await arbitrator.disputes(2);
    expect(dispute[0]).to.equal(foreignProxy.target, "Incorrect arbitrable address");
    expect(dispute[1]).to.equal(MAX_ANSWER, "Incorrect number of choices");
    expect(dispute[2]).to.equal(arbitrationCost, "Incorrect fees value stored");
    expect(await getBalance(requester)).to.equal(
      oldBalance + oneETH - toBigInt(totalCost),
      "Requester was not reimbursed correctly"
    );
    expect(await ethers.provider.getBalance(foreignProxy.target)).to.equal(0);
    await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalances(
      [homeProxy, requester],
      [-surplus, surplus]
    );
    expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(0);
    await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
  });

  it("Should cancel arbitration correctly", async () => {
    const badMaxPrevious = 11;
    await foreignProxy.connect(requester).requestArbitration(questionID, badMaxPrevious, { value: 5555 });
    await expect(deliverToHome())
      .to.emit(homeProxy, "RequestRejected")
      .withArgs(questionID, requester.address, badMaxPrevious, "Bond has changed");
    const oldBalance = await getBalance(requester);
    const cancellationFee = replyBudget + 50;
    const donation = 100;
    const surplus = replyBudget + donation - cancellationFee;
    const expectedCancellation = messagingParams(
      foreignEid,
      foreignProxy.target as string,
      foreignProxy.interface.encodeFunctionData("receiveArbitrationCancelation", [questionID, requester.address]),
      replyGasLimit
    );
    await homeEndpoint.setFee(cancellationFee);
    await homeEndpoint.setExpectedQuote(expectedCancellation, homeProxy.target);
    expect(await homeProxy.quoteReply(questionID, requester.address)).to.equal(cancellationFee);
    await expect(homeProxy.connect(other).handleRejectedRequest(questionID, requester.address)).to.be.revertedWith(
      "Top up reply budget"
    );
    expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(1);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
    await expect(homeProxy.connect(crowdfunder1).topUpReplyBudget(questionID, requester.address, { value: donation }))
      .to.emit(homeProxy, "ReplyBudgetFunded")
      .withArgs(questionID, requester.address, crowdfunder1.address, donation);
    await expect(homeProxy.connect(other).handleRejectedRequest(questionID, requester.address))
      .to.emit(homeProxy, "RequestCanceled")
      .withArgs(questionID, requester.address)
      .to.emit(homeProxy, "ReplyBudgetSpent")
      .withArgs(questionID, requester.address, cancellationFee, surplus);
    expect((await homeEndpoint.messages(0)).data).to.equal(expectedCancellation.message);
    expect((await homeEndpoint.messages(0)).options).to.equal(expectedCancellation.options);
    await expect(homeProxy.quoteReply(questionID, requester.address)).to.be.revertedWith("Invalid request status");
    expect((await foreignProxy.arbitrationRequests(arbitrationID, requester.address))[0]).to.equal(1);
    await expect(deliverToForeign())
      .to.emit(foreignProxy, "ArbitrationCanceled")
      .withArgs(questionID, requester.address);
    expect(await getBalance(requester)).to.equal(
      oldBalance + toBigInt(5555 - bridgeFee),
      "Requester was not reimbursed correctly"
    );
    const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
    expect(arbitration[0]).to.equal(0, "Status should be empty");
    expect(arbitration[1]).to.equal(0, "Deposit should be empty");
    expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(0);
    expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
    expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(surplus);
    // A canceled requester may make a fresh request, unlike a Failed requester.
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await expect(deliverToHome()).to.emit(homeProxy, "RequestNotified");
  });

  for (const custom of [false, true]) {
    it(`Should correctly handle failed dispute creation${custom ? " with custom parameters" : ""}`, async () => {
      await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      const handleFailure = (value: number) =>
        custom
          ? foreignProxy
              .connect(other)
              .handleFailedDisputeCreationCustomParameters(questionID, requester.address, 750000, { value })
          : foreignProxy.connect(other).handleFailedDisputeCreation(questionID, requester.address, { value });
      await expect(handleFailure(bridgeFee)).to.be.revertedWith("Invalid arbitration status");
      await arbitrator.setArbitrationPrice(2000); // Increase the cost so creation fails.
      await homeProxy.handleNotifiedRequest(questionID, requester.address);
      await expect(deliverToForeign())
        .to.emit(foreignProxy, "ArbitrationFailed")
        .withArgs(questionID, requester.address);
      expect((await foreignProxy.arbitrationRequests(arbitrationID, requester.address))[0]).to.equal(
        5,
        "Status should be Failed"
      );
      const expectedFailure = messagingParams(
        homeEid,
        homeProxy.target as string,
        homeProxy.interface.encodeFunctionData("receiveArbitrationFailure", [questionID, requester.address]),
        gasLimit
      );
      await foreignEndpoint.setExpectedQuote(expectedFailure, foreignProxy.target);
      expect(await foreignProxy.quoteFailedDisputeCreation(questionID, requester.address)).to.equal(bridgeFee);
      const expectedFailureSend = { ...expectedFailure, options: receiveOptions(custom ? 750000 : gasLimit) };
      await foreignEndpoint.setExpectedQuote(expectedFailureSend, foreignProxy.target);
      await expect(handleFailure(bridgeFee - 1)).to.be.revertedWith("Should cover delivery fee");
      const txFailure = handleFailure(bridgeFee + 55);
      await expect(txFailure).to.changeEtherBalances(
        [requester, other, foreignProxy],
        [arbitrationCost, -bridgeFee, -arbitrationCost]
      );
      await expect(txFailure).to.emit(foreignProxy, "ArbitrationCanceled").withArgs(questionID, requester.address);
      const message = await foreignEndpoint.messages(1);
      expect(message.options).to.equal(expectedFailureSend.options);
      expect(message.data).to.equal(expectedFailureSend.message);
      expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(
        3,
        "Failure delivery should be asynchronous"
      );
      await expect(deliverToHome(1))
        .to.emit(realitio, "MockCancelArbitrationRequest")
        .withArgs(questionID)
        .to.emit(homeProxy, "ArbitrationFailed")
        .withArgs(questionID, requester.address);
      const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
      expect(arbitration[0]).to.equal(5, "Status should not change");
      expect(arbitration[1]).to.equal(0, "Deposit should be empty");
      expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(0);
      await expect(
        foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost })
      ).to.be.revertedWith("Arbitration already requested");

      // Another paid send succeeds; its delivery cannot cancel Home twice or refund the deposit again.
      await expect(handleFailure(bridgeFee)).to.changeEtherBalance(requester, 0);
      await expect(deliverToHome()).to.be.revertedWith("Invalid request status");
    });

    it(`Should handle the ruling correctly${custom ? " using custom parameters" : ""}`, async () => {
      await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      await homeProxy.handleNotifiedRequest(questionID, requester.address);
      await deliverToForeign();
      const relay = (value: number) =>
        custom
          ? foreignProxy.connect(other).relayRuleCustomParameters(questionID, requester.address, 750000, { value })
          : foreignProxy.connect(other).relayRule(questionID, requester.address, { value });
      await expect(relay(bridgeFee)).to.be.revertedWith("Dispute not resolved");
      await expect(homeProxy.reportArbitrationAnswer(questionID, ZERO_HASH, ZERO_HASH, ZeroAddress)).to.be.revertedWith(
        "Arbitrator has not ruled yet"
      );
      await expect(arbitrator.giveRuling(2, 8)).to.emit(foreignProxy, "Ruling").withArgs(arbitrator.target, 2, 8);
      let arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
      expect(arbitration[0]).to.equal(3, "Status should be Ruled");
      expect(arbitration[3]).to.equal(8, "Stored answer is incorrect");
      const arbAnswer = zeroPadValue(toBeHex(7), 32);
      const expectedRuling = messagingParams(
        homeEid,
        homeProxy.target as string,
        homeProxy.interface.encodeFunctionData("receiveArbitrationAnswer", [questionID, arbAnswer]),
        gasLimit
      );
      await foreignEndpoint.setExpectedQuote(expectedRuling, foreignProxy.target);
      expect(await foreignProxy.quoteRelayRule(questionID, requester.address)).to.equal(bridgeFee);
      const expectedRulingSend = { ...expectedRuling, options: receiveOptions(custom ? 750000 : gasLimit) };
      await foreignEndpoint.setExpectedQuote(expectedRulingSend, foreignProxy.target);
      await expect(relay(bridgeFee - 1)).to.be.revertedWith("Should cover delivery fee");
      const txRelay = relay(bridgeFee + 55);
      await expect(txRelay).to.changeEtherBalance(other, -bridgeFee);
      await expect(txRelay).to.emit(foreignProxy, "RulingRelayed").withArgs(questionID, arbAnswer);
      const message = await foreignEndpoint.messages(1);
      expect(message.options).to.equal(expectedRulingSend.options);
      expect(message.data).to.equal(expectedRulingSend.message);
      arbitration = await foreignProxy.arbitrationRequests(arbitrationID, requester.address);
      expect(arbitration[0]).to.equal(4, "Status should be Relayed");
      expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(
        3,
        "Ruling delivery should be asynchronous"
      );
      await expect(deliverToHome()).to.emit(homeProxy, "ArbitratorAnswered").withArgs(questionID, arbAnswer);
      const txFinalize = homeProxy
        .connect(other)
        .reportArbitrationAnswer(questionID, ZERO_HASH, ZERO_HASH, ZeroAddress);
      await expect(txFinalize).to.changeEtherBalances([realitio, requester, answerer], [-initialBond, initialBond, 0]);
      await expect(txFinalize)
        .to.emit(realitio, "MockFinalize")
        .withArgs(questionID, arbAnswer)
        .to.emit(homeProxy, "ArbitrationFinished")
        .withArgs(questionID);
      expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(5);
      expect((await realitio.questions(arbitrationID)).answerer).to.equal(requester.address);
      await expect(homeProxy.quoteReply(questionID, requester.address)).to.be.revertedWith("Invalid request status");
      await expect(homeProxy.reportArbitrationAnswer(questionID, ZERO_HASH, ZERO_HASH, ZeroAddress)).to.be.revertedWith(
        "Arbitrator has not ruled yet"
      );
      await relay(bridgeFee);
      await expect(deliverToHome()).to.be.revertedWith("Invalid request status");
    });
  }

  it("Should relay refusal to arbitrate in Realitio format", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();
    await homeProxy.handleNotifiedRequest(questionID, requester.address);
    await deliverToForeign();
    await arbitrator.giveRuling(2, 0);
    await foreignProxy.connect(other).relayRule(questionID, requester.address, { value: bridgeFee });
    await expect(deliverToHome())
      .to.emit(homeProxy, "ArbitratorAnswered")
      .withArgs(questionID, toBeHex(MAX_ANSWER, 32));
  });

  it("Should correctly fund an appeal and fire the events", async () => {
    let oldBalance;
    let newBalance;
    let txFundAppeal;
    let fundingStatus;
    let tx;
    let txFee;
    let roundInfo;
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await expect(foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 11, { value: 1000 })).to.be.revertedWith(
      "No dispute to appeal."
    );
    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();
    // Check that can't fund the dispute that is not appealable.
    await expect(foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 11, { value: 1000 })).to.be.revertedWith(
      "Appeal period is over."
    );

    await arbitrator.giveAppealableRuling(2, 14, appealCost, appealTimeOut);

    // loserFee = appealCost + (appealCost * loserMultiplier / 10000) // 5000 + 5000 * 7/10 = 8500
    // 1st Funding ////////////////////////////////////
    oldBalance = await getBalance(crowdfunder1);
    txFundAppeal = foreignProxy
      .connect(crowdfunder1)
      .fundAppeal(arbitrationID, 533, { gasPrice: gasPrice, value: appealCost }); // This value doesn't fund fully.
    tx = await txFundAppeal;
    txFee = (await tx.wait())!.gasUsed * gasPrice;

    newBalance = await getBalance(crowdfunder1);
    expect(newBalance).to.equal(
      oldBalance - toBigInt(5000) - txFee,
      "The crowdfunder has incorrect balance after the first funding"
    );

    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 0);
    expect(roundInfo[1]).to.equal(0, "FeeRewards value should be 0 after partial funding");

    fundingStatus = await foreignProxy.getFundingStatus(arbitrationID, 0, 533);
    expect(fundingStatus[0]).to.equal(5000, "Incorrect amount of paidFees registered after the first funding");
    expect(fundingStatus[1]).to.equal(false, "The answer should not be fully funded after partial funding");

    await expect(txFundAppeal)
      .to.emit(foreignProxy, "Contribution")
      .withArgs(arbitrationID, 0, 533, await crowdfunder1.getAddress(), 5000); // ArbitrationID, NbRound, Ruling, Sender, Amount

    // 2nd Funding ////////////////////////////////////
    oldBalance = newBalance;
    txFundAppeal = foreignProxy
      .connect(crowdfunder1)
      .fundAppeal(arbitrationID, 533, { gasPrice: gasPrice, value: oneETH }); // Overpay to check that it's handled correctly.
    tx = await txFundAppeal;
    txFee = (await tx.wait())!.gasUsed * gasPrice;
    newBalance = await getBalance(crowdfunder1);
    expect(newBalance).to.equal(
      oldBalance - toBigInt(3500) - txFee,
      "The crowdfunder has incorrect balance after the second funding"
    );

    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 0);
    expect(roundInfo[0][0]).to.equal(8500, "Incorrect paidFees value of the fully funded answer");
    expect(roundInfo[1]).to.equal(8500, "Incorrect feeRewards value after the full funding");
    expect(roundInfo[2][0]).to.equal(533, "Incorrect funded answer stored");

    fundingStatus = await foreignProxy.getFundingStatus(arbitrationID, 0, 533);
    expect(fundingStatus[0]).to.equal(8500, "Incorrect amount of paidFees registered after the second funding");
    expect(fundingStatus[1]).to.equal(true, "The answer should be fully funded after the second funding");

    const contributionInfo = await foreignProxy.getContributionsToSuccessfulFundings(
      arbitrationID,
      0,
      await crowdfunder1.getAddress()
    );
    expect(contributionInfo[0][0]).to.equal(533, "Incorrect fully funded answer returned by contrbution info");
    expect(contributionInfo[1][0]).to.equal(8500, "Incorrect contribution value returned by contrbution info");

    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(1, "Number of rounds should not increase");

    await expect(txFundAppeal)
      .to.emit(foreignProxy, "Contribution")
      .withArgs(arbitrationID, 0, 533, await crowdfunder1.getAddress(), 3500)
      .to.emit(foreignProxy, "RulingFunded")
      .withArgs(arbitrationID, 0, 533);

    await expect(
      foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 533, { value: appealCost })
    ).to.be.revertedWith("Appeal fee is already paid.");
  });

  it("Should correctly create and fund subsequent appeal rounds", async () => {
    let roundInfo;
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 21, appealCost, appealTimeOut);

    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 14, { value: 8500 });
    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 21, { value: 5000 }); // Winner appeal fee is 6500 full.

    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(1, "Number of rounds should not increase");

    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 21, { value: 1500 });

    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(
      2,
      "Number of rounds should increase after two sides are fully funded"
    );

    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 0);
    expect(roundInfo[1]).to.equal(10000, "Incorrect feeRewards value after creating a 2nd round"); // 8500 + 6500 - 5000.

    await arbitrator.giveAppealableRuling(2, MAX_ANSWER, appealCost, appealTimeOut);

    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 0, { value: oneETH });

    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 1);
    expect(roundInfo[0][0]).to.equal(8500, "Incorrect paidFees value after funding 0 answer"); // total loser fee = 5000 + 5000 * 0.7
    expect(roundInfo[2][0]).to.equal(0, "0 answer was not stored correctly");

    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, MAX_ANSWER, { value: 6500 });

    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 1);
    expect(roundInfo[0][1]).to.equal(6500, "Incorrect paidFees value for 2nd crowdfunder");
    expect(roundInfo[1]).to.equal(10000, "Incorrect feeRewards value after creating a 3rd round"); // 8500 + 6500 - 5000.
    expect(roundInfo[2][1]).to.equal(MAX_ANSWER, "0 answer was not stored correctly");

    expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(3, "Number of rounds should increase to 3");

    // Check that newly created round is empty.
    roundInfo = await foreignProxy.getRoundInfo(arbitrationID, 2);
    expect(roundInfo[1]).to.equal(0, "Incorrect feeRewards value in fresh round");
  });

  it("Should not fund the appeal after the timeout", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 21, appealCost, appealTimeOut);

    await time.increase(appealTimeOut / 2 + 1);

    // Loser.
    await expect(
      foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 533, { value: appealCost })
    ).to.be.revertedWith("Appeal period is over for loser");

    // Adding another half will cover the whole period.
    await time.increase(appealTimeOut / 2 + 1);

    // Winner.
    await expect(
      foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 21, { value: appealCost })
    ).to.be.revertedWith("Appeal period is over.");
  });

  it("Should correctly withdraw appeal fees if a dispute had winner/loser", async () => {
    let oldBalance1;
    let oldBalance2;
    let newBalance;
    let newBalance1;
    let newBalance2;
    const requesterAddress = await requester.getAddress();
    const crowdfunder1Address = await crowdfunder1.getAddress();
    const crowdfunder2Address = await crowdfunder2.getAddress();

    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, requesterAddress);
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 5, appealCost, appealTimeOut);

    // LoserFee = 8500, WinnerFee = 6500. AppealCost = 5000.
    // 0 Round.
    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 50, { value: 4000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 50, { value: oneETH });

    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 5, { value: 6000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 5, { value: 6000 });

    await arbitrator.giveAppealableRuling(2, 5, appealCost, appealTimeOut);

    // 1 Round.
    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 44, { value: 500 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 44, { value: 8000 });

    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 5, { value: 20000 });

    await arbitrator.giveAppealableRuling(2, 5, appealCost, appealTimeOut);

    // 2 Round.
    // Partially funded side should be reimbursed.
    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 41, { value: 8499 });

    // Winner doesn't have to fund appeal in this case but let's check if it causes unexpected behaviour.
    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 5, { value: oneETH });

    await time.increase(appealTimeOut + 1);

    await expect(foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 0, 50)).to.be.revertedWith(
      "Dispute not resolved"
    );

    await arbitrator.executeRuling(2);

    let ruling = await arbitrator.currentRuling(2);

    const arbitration = await foreignProxy.arbitrationRequests(0, requesterAddress);
    expect(arbitration[0]).to.equal(3, "Status should be Ruled");
    expect(arbitration[3]).to.equal(ruling, "Stored answer is incorrect");
    expect(await foreignProxy.getTotalWithdrawableAmount(arbitrationID, crowdfunder1Address, 5)).to.equal(769);
    expect(await foreignProxy.getTotalWithdrawableAmount(arbitrationID, crowdfunder2Address, 5)).to.equal(25730);

    const oldBalance = await getBalance(requester);
    oldBalance1 = await getBalance(crowdfunder1);
    oldBalance2 = await getBalance(crowdfunder2);

    // Withdraw 0 round.
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 0, 50);

    newBalance = await getBalance(requester);
    expect(newBalance).to.equal(oldBalance, "The balance of the requester should stay the same (withdraw 0 round)");

    await foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 0, 5);

    newBalance = await getBalance(requester);
    expect(newBalance).to.equal(
      oldBalance,
      "The balance of the requester should stay the same (withdraw 0 round from winning ruling)"
    );

    // Relay the ruling to check that withdrawals are still possible.
    await foreignProxy.connect(other).relayRule(questionID, await requester.getAddress(), { value: bridgeFee });
    await deliverToHome();
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder1Address, 0, 50);

    newBalance1 = await getBalance(crowdfunder1);
    expect(newBalance1).to.equal(
      oldBalance1,
      "The balance of the crowdfunder1 should stay the same (withdraw 0 round)"
    );

    await expect(foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder1Address, 0, 5))
      .to.emit(foreignProxy, "Withdrawal")
      .withArgs(arbitrationID, 0, 5, crowdfunder1Address, 769); // The reward is 769 = (500/6500 * 10000)
    expect(await foreignProxy.getTotalWithdrawableAmount(arbitrationID, crowdfunder1Address, 5)).to.equal(0);

    newBalance1 = await getBalance(crowdfunder1);
    expect(newBalance1).to.equal(
      oldBalance1 + toBigInt(769),
      "The balance of the crowdfunder1 is incorrect after withdrawing from winning ruling 0 round"
    );

    oldBalance1 = newBalance1;

    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder1Address, 0, 5);

    newBalance1 = await getBalance(crowdfunder1);
    expect(newBalance1).to.equal(
      oldBalance1,
      "The balance of the crowdfunder1 should stay the same after withdrawing the 2nd time"
    );

    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder2Address, 0, 5);

    newBalance2 = await getBalance(crowdfunder2);
    // 12 / 13 * 10000 = 9230
    expect(newBalance2).to.equal(
      oldBalance2 + toBigInt(9230),
      "The balance of the crowdfunder2 is incorrect (withdraw 0 round)"
    );

    oldBalance2 = newBalance2;

    let contributionInfo = await foreignProxy.getContributionsToSuccessfulFundings(
      arbitrationID,
      0,
      crowdfunder1Address
    );
    expect(contributionInfo[1][1]).to.equal(0, "Contribution of crowdfunder1 should be 0");
    contributionInfo = await foreignProxy.getContributionsToSuccessfulFundings(arbitrationID, 0, crowdfunder2Address);
    expect(contributionInfo[1][0]).to.equal(0, "Contribution of crowdfunder2 should be 0");

    // Withdraw 1 round.
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 1, 5);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 1, 44);

    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder1Address, 1, 5);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder1Address, 1, 44);

    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder2Address, 1, 5);

    newBalance = await getBalance(requester);
    newBalance1 = await getBalance(crowdfunder1);
    newBalance2 = await getBalance(crowdfunder2);
    expect(newBalance).to.equal(oldBalance, "The balance of the requester should stay the same (withdraw 1 round)");
    expect(newBalance1).to.equal(
      oldBalance1,
      "The balance of the crowdfunder1 should stay the same (withdraw 1 round)"
    );
    expect(newBalance2).to.equal(
      oldBalance2 + toBigInt(10000),
      "The balance of the crowdfunder2 is incorrect (withdraw 1 round)"
    );

    contributionInfo = await foreignProxy.getContributionsToSuccessfulFundings(arbitrationID, 1, crowdfunder2Address);
    expect(contributionInfo[1][0]).to.equal(0, "Contribution of crowdfunder2 should be 0 in 1 round");
    oldBalance2 = newBalance2;

    // Withdraw 2 round.
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, requesterAddress, 2, 41);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, crowdfunder2Address, 2, 5);

    newBalance = await getBalance(requester);
    newBalance2 = await getBalance(crowdfunder2);
    expect(newBalance).to.equal(
      oldBalance + toBigInt(8499),
      "The balance of the requester is incorrect (withdraw 2 round)"
    );
    expect(newBalance2).to.equal(
      oldBalance2 + toBigInt(6500),
      "The balance of the crowdfunder2 is incorrect (withdraw 2 round)"
    );

    contributionInfo = await foreignProxy.getContributionsToSuccessfulFundings(arbitrationID, 2, crowdfunder2Address);
    expect(contributionInfo[1][0]).to.equal(0, "Contribution of crowdfunder2 should be 0 in 2 round");
    expect(await foreignProxy.getTotalWithdrawableAmount(arbitrationID, crowdfunder2Address, 5)).to.equal(0);
  });

  it("Should correctly withdraw appeal fees if the winner did not pay the fees in the round", async () => {
    let oldBalance;
    let newBalance;

    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 20, appealCost, appealTimeOut);

    // LoserFee = 8500. AppealCost = 5000.
    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 1, { value: 5000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 1, { value: 3500 });

    await foreignProxy.connect(crowdfunder2).fundAppeal(arbitrationID, 4, { value: 1000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 4, { value: 10000 });

    await arbitrator.giveAppealableRuling(2, 20, appealCost, appealTimeOut);

    await time.increase(appealTimeOut + 1);

    await arbitrator.executeRuling(2);

    oldBalance = await getBalance(requester);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, await requester.getAddress(), 0, 1);
    newBalance = await getBalance(requester);
    expect(newBalance).to.equal(oldBalance + toBigInt(3529), "The balance of the requester is incorrect"); // 5000 * 12000 / 17000.

    oldBalance = await getBalance(crowdfunder1);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, await crowdfunder1.getAddress(), 0, 1);
    newBalance = await getBalance(crowdfunder1);
    expect(newBalance).to.equal(oldBalance + toBigInt(2470), "The balance of the crowdfunder1 is incorrect (1 ruling)"); // 3500 * 12000 / 17000.

    oldBalance = newBalance;
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, await crowdfunder1.getAddress(), 0, 4);
    newBalance = await getBalance(crowdfunder1);
    expect(newBalance).to.equal(oldBalance + toBigInt(5294), "The balance of the crowdfunder1 is incorrect (4 ruling)"); // 7500 * 12000 / 17000.

    oldBalance = await getBalance(crowdfunder2);
    await foreignProxy.withdrawFeesAndRewards(arbitrationID, await crowdfunder2.getAddress(), 0, 4);
    newBalance = await getBalance(crowdfunder2);
    expect(newBalance).to.equal(oldBalance + toBigInt(705), "The balance of the crowdfunder2 is incorrect"); // 1000 * 12000 / 17000.
  });

  it("Should correctly withdraw appeal fees for multiple rounds", async () => {
    let oldBalance;
    let newBalance;

    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 3, appealCost, appealTimeOut);

    // LoserFee = 8500. AppealCost = 5000.
    // WinnerFee = 6500.
    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 1, { value: 5000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 1, { value: 3500 });

    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 3, { value: 1000 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 3, { value: 10000 });

    await arbitrator.giveAppealableRuling(2, 3, appealCost, appealTimeOut);

    await foreignProxy.connect(requester).fundAppeal(arbitrationID, 41, { value: 17 });
    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 45, { value: 22 });

    await time.increase(appealTimeOut + 1);

    await arbitrator.executeRuling(2);

    oldBalance = await getBalance(requester);

    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await requester.getAddress(), 1);
    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await requester.getAddress(), 3);
    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await requester.getAddress(), 41);

    newBalance = await getBalance(requester);
    // 1000 * 10000 / 6500 + 17 = 1538 + 17
    expect(newBalance).to.equal(oldBalance + toBigInt(1555), "The balance of the requester is incorrect");

    oldBalance = await getBalance(crowdfunder1);
    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await crowdfunder1.getAddress(), 1);
    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await crowdfunder1.getAddress(), 3);
    await foreignProxy.withdrawFeesAndRewardsForAllRounds(arbitrationID, await crowdfunder1.getAddress(), 45);

    newBalance = await getBalance(crowdfunder1);
    // 5500 * 10000 / 6500 + 22 = 8461 + 22
    expect(newBalance).to.equal(oldBalance + toBigInt(8483), "The balance of the crowdfunder1 is incorrect");
  });

  it("Should switch the ruling if the loser paid appeal fees while winner did not", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await arbitrator.giveAppealableRuling(2, 14, appealCost, appealTimeOut);

    await foreignProxy.connect(crowdfunder1).fundAppeal(arbitrationID, 50, { value: oneETH });
    await time.increase(appealTimeOut + 1);
    await arbitrator.executeRuling(2);

    const arbitration = await foreignProxy.arbitrationRequests(arbitrationID, await requester.getAddress());
    expect(arbitration[0]).to.equal(3, "Status should be Ruled");
    expect(arbitration[3]).to.equal(50, "The answer should be 50");
  });

  it("Should correctly submit evidence", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();
    await expect(foreignProxy.connect(other).submitEvidence(arbitrationID, "text"))
      .to.emit(foreignProxy, "Evidence")
      .withArgs(arbitrator.target, arbitrationID, await other.getAddress(), "text");
  });

  it("Should forbid requesting arbitration after a dispute has been created for the given question", async () => {
    await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
    await deliverToHome();

    await homeProxy.handleNotifiedRequest(questionID, await requester.getAddress());
    await deliverToForeign();

    await expect(
      foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: arbitrationCost })
    ).to.be.revertedWith("Dispute already created");
  });

  describe("BSC reply budgets", () => {
    it("Should preserve an insufficient budget and allow a third party to top it up", async () => {
      await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      const increasedReplyFee = replyBudget + 50;
      await homeEndpoint.setFee(increasedReplyFee);
      expect(await homeProxy.quoteReply(questionID, requester.address)).to.equal(increasedReplyFee);
      await expect(homeProxy.connect(other).handleNotifiedRequest(questionID, requester.address)).to.be.revertedWith(
        "Top up reply budget"
      );
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
      expect((await homeProxy.requests(questionID, requester.address))[0]).to.equal(2);
      expect(await homeEndpoint.messageCount()).to.equal(0);
      expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(replyBudget);
      await expect(homeProxy.connect(crowdfunder1).topUpReplyBudget(questionID, requester.address, { value: 50 }))
        .to.emit(homeProxy, "ReplyBudgetFunded")
        .withArgs(questionID, requester.address, crowdfunder1.address, 50);
      await expect(homeProxy.connect(other).handleNotifiedRequest(questionID, requester.address))
        .to.emit(homeProxy, "ReplyBudgetSpent")
        .withArgs(questionID, requester.address, increasedReplyFee, 0);
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
      expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(0);
      expect(await ethers.provider.getBalance(homeEndpoint.target)).to.equal(increasedReplyFee);
      await expect(deliverToForeign()).to.emit(foreignProxy, "ArbitrationCreated");
    });

    it("Should isolate top-ups by question and requester and let only the requester withdraw unused donations", async () => {
      const secondQuestionID = zeroPadValue(toBeHex(1), 32);
      await realitio.connect(requester).askQuestion("second question");
      await realitio.connect(answerer).submitAnswer(secondQuestionID, answer, initialBond, { value: initialBond });
      await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      await foreignProxy.connect(requester).requestArbitration(secondQuestionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      // A competing requester is rejected by Reality, but still has its own reply budget.
      await foreignProxy.connect(other).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      const donation = 100;
      const increasedReplyFee = replyBudget + 50;
      await homeEndpoint.setFee(increasedReplyFee);
      await homeProxy.connect(crowdfunder1).topUpReplyBudget(secondQuestionID, requester.address, { value: donation });
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
      expect(await homeProxy.replyBudgets(secondQuestionID, requester.address)).to.equal(replyBudget + donation);
      expect(await homeProxy.replyBudgets(questionID, other.address)).to.equal(replyBudget);
      await expect(homeProxy.handleNotifiedRequest(questionID, requester.address)).to.be.revertedWith(
        "Top up reply budget"
      );
      await expect(homeProxy.handleRejectedRequest(questionID, other.address)).to.be.revertedWith(
        "Top up reply budget"
      );
      await expect(homeProxy.connect(other).handleNotifiedRequest(secondQuestionID, requester.address))
        .to.emit(homeProxy, "ReplyBudgetSpent")
        .withArgs(secondQuestionID, requester.address, increasedReplyFee, 50);
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
      expect(await homeProxy.replyBudgets(secondQuestionID, requester.address)).to.equal(0);
      expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(50);
      expect(await homeProxy.withdrawableReplyFunds(crowdfunder1.address)).to.equal(0);
      await expect(homeProxy.connect(crowdfunder1).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
      await expect(homeProxy.connect(other).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
      const txWithdrawal = homeProxy.connect(requester).withdrawReplyFunds();
      await expect(txWithdrawal).to.changeEtherBalances([homeProxy, requester], [-50, 50]);
      await expect(txWithdrawal)
        .to.emit(homeProxy, "ReplyFundsWithdrawn")
        .withArgs(requester.address, requester.address, 50);
      await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
      expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(0);
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(replyBudget);
      expect(await homeProxy.replyBudgets(secondQuestionID, requester.address)).to.equal(0);
      expect(await homeProxy.replyBudgets(questionID, other.address)).to.equal(replyBudget);
      expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(2 * replyBudget);
    });

    it("Should spend a post-acknowledgement top-up on a new packet without creating a second dispute", async () => {
      await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      await homeProxy.handleNotifiedRequest(questionID, requester.address);
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
      await expect(homeProxy.handleNotifiedRequest(questionID, requester.address)).to.be.revertedWith(
        "Top up reply budget"
      );
      const donation = replyFee + 50;
      await homeProxy.connect(crowdfunder1).topUpReplyBudget(questionID, requester.address, { value: donation });
      await expect(homeProxy.connect(other).handleNotifiedRequest(questionID, requester.address))
        .to.emit(homeProxy, "ReplyBudgetSpent")
        .withArgs(questionID, requester.address, replyFee, 50);
      expect(await homeEndpoint.messageCount()).to.equal(2);
      expect((await homeEndpoint.messages(0)).guid).not.to.equal((await homeEndpoint.messages(1)).guid);
      expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
      const surplus = replyBudget - replyFee + 50;
      expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(surplus);
      // Deliver the resend first; the original acknowledgement must have no additional effect.
      await expect(deliverToForeign(1))
        .to.emit(foreignProxy, "ArbitrationCreated")
        .withArgs(questionID, requester.address, 2);
      await expect(deliverToForeign(0)).to.be.revertedWith("Invalid arbitration status");
      expect(await foreignProxy.getNumberOfRounds(arbitrationID)).to.equal(1);
      expect(await ethers.provider.getBalance(homeEndpoint.target)).to.equal(2 * replyFee);
      await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(requester, surplus);
      await arbitrator.giveRuling(2, 8);
      await foreignProxy.relayRule(questionID, requester.address, { value: bridgeFee });
      await deliverToHome();
      expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(0);
      await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
      expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(0);
    });

    for (const failure of [false, true]) {
      it(`Should release a post-acknowledgement top-up when ${failure ? "failure" : "a ruling"} arrives before a resend`, async () => {
        await foreignProxy.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost });
        await deliverToHome();
        await homeProxy.handleNotifiedRequest(questionID, requester.address);
        const originalSurplus = replyBudget - replyFee;
        expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(originalSurplus);
        const donation = 350;
        const combinedCredit = originalSurplus + donation;
        await homeProxy.connect(crowdfunder1).topUpReplyBudget(questionID, requester.address, { value: donation });
        expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(donation);
        expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(originalSurplus);
        if (failure) await arbitrator.setArbitrationPrice(2000);
        await deliverToForeign();
        if (failure) {
          await foreignProxy
            .connect(other)
            .handleFailedDisputeCreation(questionID, requester.address, { value: bridgeFee });
        } else {
          await arbitrator.giveRuling(2, 8);
          await foreignProxy.connect(other).relayRule(questionID, requester.address, { value: bridgeFee });
        }
        // Source submission does not release destination funds.
        expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(donation);
        expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(originalSurplus);
        await deliverToHome();
        expect(await homeProxy.replyBudgets(questionID, requester.address)).to.equal(0);
        expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(combinedCredit);
        expect(await homeEndpoint.messageCount()).to.equal(1, "No resend should have been paid for");
        await expect(homeProxy.handleNotifiedRequest(questionID, requester.address)).to.be.revertedWith(
          "Invalid request status"
        );
        await expect(
          homeProxy.connect(crowdfunder1).topUpReplyBudget(questionID, requester.address, { value: 1 })
        ).to.be.revertedWith("Invalid request status");
        await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalances(
          [homeProxy, requester],
          [-combinedCredit, combinedCredit]
        );
        await expect(homeProxy.connect(requester).withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
        // A new paid terminal packet cannot release the same donation a second time.
        if (failure) {
          await foreignProxy.handleFailedDisputeCreation(questionID, requester.address, { value: bridgeFee });
        } else {
          await foreignProxy.relayRule(questionID, requester.address, { value: bridgeFee });
        }
        await expect(deliverToHome()).to.be.revertedWith("Invalid request status");
        expect(await homeProxy.withdrawableReplyFunds(requester.address)).to.equal(0);
        expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(0);
      });
    }

    it("Should preserve a contract requester's credit on rejection and pay it only once during a callback", async () => {
      const Requester = await ethers.getContractFactory("MockBSCRequester", governor);
      const contractRequester = await Requester.deploy(foreignProxy.target, homeProxy.target);
      const requestingAddress = await contractRequester.getAddress();
      await expect(
        contractRequester.connect(requester).requestArbitration(questionID, maxPrevious, { value: totalCost })
      )
        .to.emit(foreignProxy, "ArbitrationRequested")
        .withArgs(questionID, requestingAddress, maxPrevious);
      const request = await foreignProxy.arbitrationRequests(arbitrationID, requestingAddress);
      expect(request.status).to.equal(1);
      expect(request.deposit).to.equal(arbitrationCost);
      expect((await foreignProxy.arbitrationRequests(arbitrationID, requester.address)).status).to.equal(0);
      await deliverToHome();
      expect(await homeProxy.questionIDToRequester(questionID)).to.equal(requestingAddress);
      expect(await homeProxy.replyBudgets(questionID, requestingAddress)).to.equal(replyBudget);

      // Other spendable BNB must remain protected even if the withdrawal recipient reenters.
      const secondQuestionID = zeroPadValue(toBeHex(1), 32);
      await realitio.askQuestion("second question");
      await realitio.connect(answerer).submitAnswer(secondQuestionID, answer, initialBond, { value: initialBond });
      await foreignProxy.connect(other).requestArbitration(secondQuestionID, maxPrevious, { value: totalCost });
      await deliverToHome();
      await homeProxy.connect(other).handleNotifiedRequest(questionID, requestingAddress);
      await deliverToForeign();
      expect(await foreignProxy.arbitrationIDToRequester(arbitrationID)).to.equal(requestingAddress);
      expect((await foreignProxy.arbitrationRequests(arbitrationID, requestingAddress)).status).to.equal(2);

      const surplus = replyBudget - replyFee;
      expect(await homeProxy.withdrawableReplyFunds(requestingAddress)).to.equal(surplus);
      await contractRequester.setReceiveMode(true, false);
      await expect(contractRequester.withdrawReplyFunds()).to.be.revertedWith("BNB withdrawal failed");
      expect(await homeProxy.withdrawableReplyFunds(requestingAddress)).to.equal(surplus);
      expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(replyBudget + surplus);
      expect(await ethers.provider.getBalance(contractRequester.target)).to.equal(0);
      expect(await contractRequester.received()).to.equal(0);

      await contractRequester.setReceiveMode(false, true);
      const txWithdrawal = contractRequester.withdrawReplyFunds();
      await expect(txWithdrawal).to.changeEtherBalances([homeProxy, contractRequester], [-surplus, surplus]);
      await expect(txWithdrawal)
        .to.emit(homeProxy, "ReplyFundsWithdrawn")
        .withArgs(requestingAddress, requestingAddress, surplus);
      expect(await contractRequester.reentryAttempted()).to.equal(true);
      expect(await contractRequester.receiveCount()).to.equal(1);
      expect(await contractRequester.received()).to.equal(surplus);
      expect(await homeProxy.withdrawableReplyFunds(requestingAddress)).to.equal(0);
      expect(await homeProxy.replyBudgets(secondQuestionID, other.address)).to.equal(replyBudget);
      expect(await ethers.provider.getBalance(homeProxy.target)).to.equal(replyBudget);
      await expect(contractRequester.withdrawReplyFunds()).to.changeEtherBalance(homeProxy, 0);
      expect(await contractRequester.receiveCount()).to.equal(1);
    });
  });

  async function deployContracts(signer: HardhatEthersSigner) {
    const Arbitrator = await ethers.getContractFactory("AutoAppealableArbitrator", signer);
    const arbitrator = await Arbitrator.deploy(String(arbitrationCost));
    const Endpoint = await ethers.getContractFactory("MockLayerZeroEndpoint", signer);
    const homeEndpoint = await Endpoint.deploy(homeEid, replyFee);
    const foreignEndpoint = await Endpoint.deploy(foreignEid, bridgeFee);
    await homeEndpoint.setRemoteEndpoint(foreignEid, foreignEndpoint.target);
    await foreignEndpoint.setRemoteEndpoint(homeEid, homeEndpoint.target);
    const Realitio = await ethers.getContractFactory("MockRealitio", signer);
    const realitio = await Realitio.deploy();
    const ForeignProxy = await ethers.getContractFactory("RealitioForeignProxyBSC", signer);
    const HomeProxy = await ethers.getContractFactory("RealitioHomeProxyBSC", signer);
    const address = await signer.getAddress();
    const nonce = await signer.getNonce();
    const homeProxyAddress = ethers.getCreateAddress({
      from: address,
      nonce: nonce + 1, // Add 1 since homeProxy deployment will be after foreignProxy.
    });
    const foreignProxy = await ForeignProxy.deploy(
      other, // Use other address as placeholder for wNative, as in the other pairs' fixtures.
      arbitrator.target,
      arbitratorExtraData,
      metaEvidence,
      winnerMultiplier,
      loserMultiplier,
      loserAppealPeriodMultiplier,
      homeProxyAddress,
      homeChainId,
      {
        endpoint: foreignEndpoint.target,
        homeEid,
        delegate: address,
        gasLimit,
        replyBudget,
      }
    );
    const homeProxy = await HomeProxy.deploy(
      realitio.target,
      metadata,
      foreignProxy.target,
      foreignChainId,
      homeEndpoint.target,
      foreignEid,
      address,
      replyGasLimit
    );
    return { homeEndpoint, foreignEndpoint, arbitrator, realitio, foreignProxy, homeProxy };
  }

  // Delivery is an explicit second transaction, through both endpoints and the real lzReceive entry point.
  async function deliverToHome(messageID?: number | bigint) {
    const id = messageID ?? (await foreignEndpoint.messageCount()) - 1n;
    const message = await foreignEndpoint.messages(id);
    return foreignEndpoint.deliver(id, { value: message.receiveValue });
  }

  async function deliverToForeign(messageID?: number | bigint) {
    const id = messageID ?? (await homeEndpoint.messageCount()) - 1n;
    return homeEndpoint.deliver(id);
  }

  function receiveOptions(gas: number, value = 0) {
    return value === 0
      ? ethers.solidityPacked(["uint16", "uint8", "uint16", "uint8", "uint128"], [3, 1, 17, 1, gas])
      : ethers.solidityPacked(["uint16", "uint8", "uint16", "uint8", "uint128", "uint128"], [3, 1, 33, 1, gas, value]);
  }

  function messagingParams(
    dstEid: number,
    receiver: string,
    message: string,
    gas: number,
    value = 0
  ): MessagingParamsStruct {
    return {
      dstEid,
      receiver: zeroPadValue(receiver, 32),
      message,
      options: receiveOptions(gas, value),
      payInLzToken: false,
    };
  }

  function requestPayload(id: string, requestingAddress: string, bondLimit: number) {
    return ethers.concat([
      homeProxy.interface.getFunction("receiveArbitrationRequest")!.selector,
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "address", "uint256", "uint128"],
        [id, requestingAddress, bondLimit, replyBudget]
      ),
    ]);
  }

  async function getBalance(account: HardhatEthersSigner) {
    return account.provider.getBalance(await account.getAddress());
  }
});
