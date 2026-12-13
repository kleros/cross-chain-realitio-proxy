const { realityETHConfig } = require("@reality.eth/contracts");
const { homeChains, metadata } = require("../shared");
const { bscTestnet, bsc } = homeChains;

// Reality registry uses BNB for the native token on both chains (including testnet).
// https://github.com/RealityETH/reality-eth-monorepo/tree/main/packages/contracts/chains/deployments
// LayerZero V2: https://metadata.layerzero-api.com/v1/metadata/deployments
const homeParameters = {
  [bscTestnet.chainId]: {
    realitio: realityETHConfig(bscTestnet.chainId, "BNB", "3.0").address,
    endpoint: "0x6EDCE65403992e310A62460808c4b910D972f10f", // Local BSC Testnet endpoint.
    foreignEid: 40161, // Ethereum Sepolia, not its EVM chain ID.
    replyGasLimit: 5000000,
  },
  [bsc.chainId]: {
    realitio: realityETHConfig(bsc.chainId, "BNB", "3.0").address,
    endpoint: "0x1a44076050125825900e736c501f859c50fE728c", // Local BSC Mainnet endpoint.
    foreignEid: 30101, // Ethereum Mainnet.
    replyGasLimit: 5000000,
  },
};

async function deployHomeProxy({ deploy, from, parameters, foreignChainId, foreignProxy }) {
  const { realitio, endpoint, foreignEid, replyGasLimit } = parameters;
  // The local deployer is the initial owner and LayerZero endpoint delegate.
  const args = [realitio, metadata, foreignProxy, foreignChainId, endpoint, foreignEid, from, replyGasLimit];
  console.log("BSC Home constructor arguments:", args);
  return await deploy("RealitioHomeProxyBSC", { from, args, log: true });
}

const supportedChainIds = Object.keys(homeParameters).map(Number);

module.exports = { deployHomeProxy, homeParameters, supportedChainIds };
