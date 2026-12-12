// Pure-JS BIP-173 Bech32 encoder for converting CIP-30 hex Cardano addresses
// into human-readable Bech32 addresses (addr_test1... / addr1...) without WASM overhead.

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >> i) & 1) {
        chk ^= GEN[i];
      }
    }
  }
  return chk;
}

function hrpExpand(hrp) {
  const ret = [];
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) >> 5);
  }
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) & 31);
  }
  return ret;
}

function createChecksum(hrp, data) {
  const values = hrpExpand(hrp).concat(data).concat([0, 0, 0, 0, 0, 0]);
  const mod = polymod(values) ^ 1;
  const ret = [];
  for (let p = 0; p < 6; p++) {
    ret.push((mod >> (5 * (5 - p))) & 31);
  }
  return ret;
}

function convertBits(data, fromBits, toBits, pad = true) {
  let acc = 0;
  let bits = 0;
  const ret = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) {
    ret.push((acc << (toBits - bits)) & maxv);
  }
  return ret;
}

function encodeBech32(hrp, bytes) {
  const words = convertBits(bytes, 8, 5, true);
  const combined = words.concat(createChecksum(hrp, words));
  return `${hrp}1${combined.map((d) => BECH32_CHARSET[d]).join("")}`;
}

export function hexToBytes(hex) {
  const clean = String(hex || "").trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error("Invalid hex address returned by wallet.");
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return bytes;
}

export function cip30HexAddressToBech32(hexAddress) {
  if (!hexAddress) return "";
  if (hexAddress.startsWith("addr")) return hexAddress;
  const bytes = hexToBytes(hexAddress);
  const header = bytes[0];
  const addrType = (header >> 4) & 0x0f;
  const networkId = header & 0x0f;
  const isReward = addrType === 0x0e || addrType === 0x0f;
  const hrp = isReward
    ? networkId === 1 ? "stake" : "stake_test"
    : networkId === 1 ? "addr" : "addr_test";
  return encodeBech32(hrp, bytes);
}

export function shortenAddress(address, start = 14, end = 8) {
  if (!address) return "";
  if (address.length <= start + end + 3) return address;
  return `${address.slice(0, start)}...${address.slice(-end)}`;
}

export function shortenHash(hash, start = 10, end = 8) {
  if (!hash) return "";
  if (hash.length <= start + end + 3) return hash;
  return `${hash.slice(0, start)}...${hash.slice(-end)}`;
}
