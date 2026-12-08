#!/usr/bin/env node
// 票 #199：验证 Tauri updater 的 minisign 签名（不依赖外部 CLI）。
//
// 只验「产物字节 → .sig 主签名」这一段，即 updater 安装前真正依赖的完整性校验；
// 公钥从 tauri.conf.json 的 plugins.updater.pubkey 读，保证「conf 里那把公钥能验过」。
//
// 退出码：0 通过 / 1 失败（缺文件、格式坏、keyId 不符、验签不过）。
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function parseArgs(argv) {
  const options = {
    artifact: null,
    signature: null,
    config: "src-tauri/tauri.conf.json",
    pubkeyBase64: null,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (
      flag === "--artifact" ||
      flag === "--signature" ||
      flag === "--config" ||
      flag === "--pubkey-base64"
    ) {
      if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少取值`);
      index += 1;
      if (flag === "--artifact") options.artifact = value;
      if (flag === "--signature") options.signature = value;
      if (flag === "--config") options.config = value;
      if (flag === "--pubkey-base64") options.pubkeyBase64 = value;
      continue;
    }
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(
        "用法：node tools/release/verify-updater-signature.mjs --artifact <exe> --signature <exe.sig> [--config tauri.conf.json | --pubkey-base64 <b64>] [--json]\n",
      );
      process.exit(0);
    }
    throw new Error(`未知参数：${flag}`);
  }
  if (!options.artifact) throw new Error("缺少 --artifact");
  if (!options.signature) throw new Error("缺少 --signature");
  return options;
}

function fail(message) {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
}

// tauri.conf.json 里的 pubkey 是「公钥文件内容的 base64」，不是裸公钥。
function readPublicKeyPacket(options) {
  const base64 = options.pubkeyBase64
    ? options.pubkeyBase64
    : JSON.parse(readFileSync(resolve(options.config), "utf8")).plugins?.updater?.pubkey;
  if (typeof base64 !== "string" || base64.trim().length === 0) {
    throw new Error("tauri.conf.json 缺少 plugins.updater.pubkey");
  }
  const text = Buffer.from(base64.trim(), "base64").toString("utf8").trim();
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2 || !lines[0].startsWith("untrusted comment:")) {
    throw new Error("公钥文件格式不是 minisign（缺 untrusted comment 行）");
  }
  const packet = Buffer.from(lines.at(-1).trim(), "base64");
  if (packet.length !== 42) {
    throw new Error(`公钥 packet 长度应为 42 字节，实际 ${packet.length}`);
  }
  if (packet.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error(`公钥算法不是 Ed25519：${packet.subarray(0, 2).toString("ascii")}`);
  }
  return { algorithm: "Ed25519", keyId: packet.subarray(2, 10), publicKey: packet.subarray(10) };
}

function readSignature(file) {
  const raw = readFileSync(resolve(file), "utf8").trim();
  let text = Buffer.from(raw, "base64").toString("utf8");
  if (!text.includes("untrusted comment:")) {
    // 兼容直接传 minisign 文本（而不是 Tauri 的 base64 包装）。
    text = raw;
  }
  const lines = text.split(/\r?\n/);
  const commentIndex = lines.findIndex((line) => line.startsWith("untrusted comment:"));
  if (commentIndex < 0 || lines.length < commentIndex + 2) {
    throw new Error("签名文件格式不是 minisign（缺 untrusted comment / 签名行）");
  }
  const packet = Buffer.from(lines[commentIndex + 1].trim(), "base64");
  if (packet.length !== 74) {
    throw new Error(`签名 packet 长度应为 74 字节，实际 ${packet.length}`);
  }
  const trustedIndex = lines.findIndex((line) => line.startsWith("trusted comment:"));
  return {
    algorithm: packet.subarray(0, 2).toString("ascii"),
    keyId: packet.subarray(2, 10),
    signature: packet.subarray(10),
    trustedComment:
      trustedIndex >= 0 ? lines[trustedIndex].slice("trusted comment:".length).trim() : null,
  };
}

function ed25519Verify(publicKey, message, signature) {
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
    format: "der",
    type: "spki",
  });
  return verify(null, message, key, signature);
}

try {
  const options = parseArgs(process.argv.slice(2));
  const artifact = readFileSync(resolve(options.artifact));
  const pub = readPublicKeyPacket(options);
  const sig = readSignature(options.signature);

  if (!["Ed", "ED"].includes(sig.algorithm)) {
    throw new Error(`不支持的签名算法：${sig.algorithm}（只接受 Ed25519）`);
  }
  if (!pub.keyId.equals(sig.keyId)) {
    throw new Error(
      `签名 keyId ${sig.keyId.toString("hex")} 与 conf 公钥 keyId ${pub.keyId.toString("hex")} 不一致——这把私钥不是发布密钥`,
    );
  }

  // Tauri 的 minisign 实现对文件做 BLAKE2b-512 预哈希；Ed 再作为兼容回退。
  const digest = createHash("blake2b512").update(artifact).digest();
  let verifiedWith = "blake2b512+ed25519";
  let ok = ed25519Verify(pub.publicKey, digest, sig.signature);
  if (!ok && sig.algorithm === "Ed") {
    verifiedWith = "ed25519";
    ok = ed25519Verify(pub.publicKey, artifact, sig.signature);
  }
  if (!ok) {
    fail("验签失败：产物内容与签名不匹配（可能被篡改，或 .sig 不属于该文件）");
  }

  const artifactSha256 = createHash("sha256").update(artifact).digest("hex");
  const summary = {
    ok: true,
    algorithm: sig.algorithm,
    verifiedWith,
    keyId: sig.keyId.toString("hex"),
    artifactSha256,
    artifactBytes: artifact.length,
    trustedComment: sig.trustedComment,
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    process.stdout.write(`OK: ${verifiedWith} 验签通过；keyId=${summary.keyId}\n`);
    process.stdout.write(`artifact sha256=${artifactSha256}\n`);
    if (sig.trustedComment) process.stdout.write(`trusted comment: ${sig.trustedComment}\n`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
