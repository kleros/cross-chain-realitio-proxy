const { encodeExtraData, eth, getMetaEvidenceCID } = require("../shared");

// Local Ethereum endpoints, paired with the BSC LayerZero EIDs.
// https://metadata.layerzero-api.com/v1/metadata/deployments
const foreignParameters = {
  bscTestnet: {
    numberOfJurors: 1,
    endpoint: "0x6EDCE65403992e310A62460808c4b910D972f10f",
    homeEid: 40102,
    gasLimit: 200000,
    replyBudget: eth("0.0005"), // BNB delivered to Home.
  },
  bsc: {
    numberOfJurors: 15,
    endpoint: "0x1a44076050125825900e736c501f859c50fE728c",
    homeEid: 30102,
    gasLimit: 200000,
    replyBudget: eth("0.0191"), // Re-quote the mainnet BNB budget before deployment.
  },
};

async function deployForeignProxy({
  deploy,
  from,
  parameters,
  homeNetworkName,
  homeChainId,
  homeProxy,
  wNative,
  arbitrator,
  courts,
  multipliers,
}) {
  const { numberOfJurors, endpoint, homeEid, gasLimit, replyBudget } = parameters;

  const metaEvidence = getMetaEvidenceCID(homeNetworkName);
  const arbitratorExtraData = encodeExtraData(courts.oracle, numberOfJurors);

  const lzConfig = { endpoint, homeEid, delegate: from, gasLimit, replyBudget: replyBudget.toString() };
  const args = [
    wNative,
    arbitrator,
    arbitratorExtraData,
    metaEvidence,
    ...multipliers,
    homeProxy,
    homeChainId,
    lzConfig,
  ];
  console.log("BSC Foreign constructor arguments:", args);
  return await deploy("RealitioForeignProxyBSC", { from, args, log: true });
}

const getHomeProxyName = () => "RealitioHomeProxyBSC";
const supportedHomeChains = Object.keys(foreignParameters);

module.exports = { foreignParameters, supportedHomeChains, deployForeignProxy, getHomeProxyName };
