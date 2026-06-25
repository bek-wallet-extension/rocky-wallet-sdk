import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  RockyWalletError,
  createRockyWalletClient,
  createRockyWalletSdk,
  rockyWallet,
  utils,
} from "../src/index.js";

const ACCOUNT = {
  partyId: "rockywallet-account2::1220c544dbaef462a812d91890fb804efac783fa386eab505a4e02d56dc8496eb353",
  displayName: "Account 2",
  networkId: "CANTON_NETWORK",
  fingerprint: "1220c544dbaef462a812d91890fb804efac783fa386eab505a4e02d56dc8496eb353",
  externalSigningKey: {
    algorithm: "ed25519",
    publicKey: "mock-public-key",
  },
};

const originalWindow = globalThis.window;

afterEach(() => {
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
});

test("detects the Rocky Wallet extension provider", async () => {
  const provider = makeProvider();
  globalThis.window = makeWindow(provider);

  assert.deepEqual(await rockyWallet.checkExtensionAvailability(), {
    status: "installed",
    currentVersion: "0.1.0",
    minimalCapableVersion: "0.1.0",
    isExtensionCapableByVersion: true,
  });
  assert.equal(await rockyWallet.getWalletVersion(), "0.1.0");
});

test("waits for the extension initialization event before reporting availability", async () => {
  const win = makeWindow();
  globalThis.window = win;

  const availability = rockyWallet.checkExtensionAvailability({ timeoutMs: 50 });
  queueMicrotask(() => {
    win.rockyWallet = makeProvider({ version: "0.1.1" });
    win.dispatchEvent(new Event("rockyWallet#initialized"));
  });

  assert.equal((await availability).status, "installed");
  assert.equal((await rockyWallet.getWalletVersion()).currentVersion ?? (await rockyWallet.getWalletVersion()), "0.1.1");
});

test("returns notInstalled when no extension provider is injected", async () => {
  globalThis.window = makeWindow();

  assert.deepEqual(await rockyWallet.checkExtensionAvailability({ timeoutMs: 1 }), {
    status: "notInstalled",
    minimalCapableVersion: "0.1.0",
    isExtensionCapableByVersion: false,
  });
  await assert.rejects(() => rockyWallet.getPrimaryAccount({ timeoutMs: 1 }), RockyWalletError);
});

test("delegates account, balance, signing, transfer, and offer calls to the extension provider", async () => {
  const calls = [];
  const provider = makeProvider({ calls });
  const sdk = createRockyWalletSdk({ provider });

  assert.deepEqual(await sdk.connect({ name: "Rocky Exchange", target: "local" }), {
    isConnected: true,
    account: ACCOUNT,
  });
  assert.deepEqual(await sdk.getPrimaryAccount(), ACCOUNT);
  assert.deepEqual(await sdk.getActiveAccount(), ACCOUNT);
  assert.deepEqual(await sdk.getAccounts(), [ACCOUNT]);
  assert.deepEqual(await sdk.getActiveNetwork(), { id: "CANTON_NETWORK", name: "Canton Mainnet" });
  assert.deepEqual(await sdk.isConnected(), { isConnected: true, account: ACCOUNT });
  assert.equal((await sdk.status()).connection.isConnected, true);
  assert.deepEqual(await sdk.getCoinsBalance({ party: ACCOUNT.partyId }), {
    tokens: [{ symbol: "CC", amount: "8.54026" }],
  });
  assert.equal(
    await sdk.signMessage({
      message: { hex: "0x68656c6c6f" },
      metaData: { app: "Rocky Exchange", purpose: "authentication" },
    }),
    "rocky-wallet:signed",
  );
  assert.deepEqual(await sdk.submitCommands({ to: "Rocky::party", token: "CC", amount: "1" }), {
    status: true,
    transferId: "transfer-1",
  });
  assert.deepEqual(await sdk.transfer("Rocky::party", "2", "CC", { memo: "test" }), {
    status: true,
    transferId: "transfer-1",
  });
  assert.deepEqual(await sdk.getNodeOffers({ party: ACCOUNT.partyId }), { items: [{ id: "offer-1" }] });
  assert.deepEqual(await sdk.submitInstructionChoice({ transferCid: "offer-1", choice: "Accept" }), { status: true });

  assert.deepEqual(
    calls.map((call) => call.method),
    [
      "connect",
      "getPrimaryAccount",
      "getPrimaryAccount",
      "getPrimaryAccount",
      "getActiveNetwork",
      "getPrimaryAccount",
      "getActiveNetwork",
      "getPrimaryAccount",
      "getCoinsBalance",
      "signMessage",
      "submitCommands",
      "transfer",
      "getNodeOffers",
      "submitInstructionChoice",
    ],
  );
});

test("utilities match the Console SDK parser helpers", () => {
  const bytes = new Uint8Array([104, 101, 108, 108, 111]);

  assert.equal(utils.toHex(bytes), "0x68656c6c6f");
  assert.deepEqual(utils.hexToBytes("0x68656c6c6f"), bytes);
  assert.equal(utils.toBase64(bytes), "aGVsbG8=");
  assert.deepEqual(utils.base64ToBytes("aGVsbG8="), bytes);
  assert.equal(utils.hexToBase64("0x68656c6c6f"), "aGVsbG8=");
  assert.equal(utils.base64ToHex("aGVsbG8="), "0x68656c6c6f");
  assert.equal(utils.equalBytes(bytes, new Uint8Array([104, 101, 108, 108, 111])), true);
  assert.equal(utils.equalBytes(bytes, new Uint8Array([104])), false);
});

test("supports Loop-style init and connect lifecycle", async () => {
  const accepted = [];
  const provider = makeProvider();
  const client = createRockyWalletClient({ provider });

  client.init({
    appName: "Rocky Exchange",
    onAccept: (connectedProvider) => accepted.push(connectedProvider),
  });

  const connect = await client.connect();

  assert.equal(connect.isConnected, true);
  assert.equal(client.provider, provider);
  assert.equal(accepted[0], provider);
  assert.deepEqual(await client.wallet.transfer("Rocky::party", 3, "CC", { memo: "loop-style" }), {
    status: true,
    transferId: "transfer-1",
  });
});

test("wallet facade rejects with a stable SDK error before connection", async () => {
  const client = createRockyWalletClient({ provider: makeProvider() });
  client.init({ appName: "Rocky Exchange" });

  await assert.rejects(
    () => client.wallet.transfer("Rocky::party", "1", "CC"),
    (error) =>
      error instanceof RockyWalletError &&
      error.code === 4900 &&
      /SDK not connected/.test(error.message),
  );
});

test("normalizes provider request failures into RockyWalletError", async () => {
  const provider = makeProvider();
  provider.signMessage = async () => {
    const error = new Error("Signature request rejected");
    error.code = "USER_REJECTED";
    throw error;
  };
  const sdk = createRockyWalletSdk({ provider });

  await assert.rejects(
    () => sdk.signMessage({ message: { hex: "0x68656c6c6f" } }),
    (error) =>
      error instanceof RockyWalletError &&
      error.code === 4001 &&
      error.message === "Signature request rejected" &&
      error.data?.causeCode === "USER_REJECTED",
  );
});

function makeWindow(provider) {
  const win = new EventTarget();
  win.location = { origin: "https://demo.rocky.exchange" };
  if (provider) win.rockyWallet = provider;
  return win;
}

function makeProvider({ calls = [], version = "0.1.0" } = {}) {
  return {
    isRockyWallet: true,
    version,
    async connect(options) {
      calls.push({ method: "connect", params: options });
      return { isConnected: true, account: ACCOUNT };
    },
    async disconnect() {
      calls.push({ method: "disconnect" });
      return { status: true };
    },
    async getPrimaryAccount() {
      calls.push({ method: "getPrimaryAccount" });
      return ACCOUNT;
    },
    async getActiveNetwork() {
      calls.push({ method: "getActiveNetwork" });
      return { id: "CANTON_NETWORK", name: "Canton Mainnet" };
    },
    async getCoinsBalance(params) {
      calls.push({ method: "getCoinsBalance", params });
      return { tokens: [{ symbol: "CC", amount: "8.54026" }] };
    },
    async signMessage(input) {
      calls.push({ method: "signMessage", params: input });
      return "rocky-wallet:signed";
    },
    async submitCommands(input) {
      calls.push({ method: "submitCommands", params: input });
      return { status: true, transferId: "transfer-1" };
    },
    async transfer(to, amount, instrument, options) {
      calls.push({ method: "transfer", params: { to, amount, instrument, options } });
      return { status: true, transferId: "transfer-1" };
    },
    async getNodeOffers(input) {
      calls.push({ method: "getNodeOffers", params: input });
      return { items: [{ id: "offer-1" }] };
    },
    async submitInstructionChoice(input) {
      calls.push({ method: "submitInstructionChoice", params: input });
      return { status: true };
    },
  };
}
