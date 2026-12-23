/** Tufa owns inventory-store configuration/lifetime; wallet owns admission decisions. */
import { Wallet, type WalletBaser, WalletDerivedUpdates } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { type Operation, resource } from "effection";
import { type CommandStoreArgs, parseBooleanOption, parseStringOption } from "keri-ts/cli";
import type { RegistryStore } from "keri-ts/db";
import {
  type AgentRuntime,
  type AgentRuntimeOptions,
  createAgentRuntime,
  type Exchanger,
  type Habery,
  systemClock,
} from "keri-ts/runtime";
import { NodeHttpClient } from "keri-ts/runtime/node";

/** Parse store selection before opening application or protocol resources. */
export function walletStoreArgs(args: Record<string, unknown>): CommandStoreArgs {
  return {
    name: parseStringOption(args.name, "name"),
    base: parseStringOption(args.base, "base"),
    headDirPath: parseStringOption(args.headDirPath, "headDirPath"),
    passcode: parseStringOption(args.passcode, "passcode"),
    compat: parseBooleanOption(args.compat, "compat"),
  };
}

/** The wallet inventory stored beside `hby`, open until the enclosing scope ends. */
function openInventory(hby: Habery): Operation<WalletBaser> {
  return resource(function*(provide) {
    const db = yield* createWalletBaser({
      name: hby.name,
      base: hby.base,
      temp: hby.temp,
      headDirPath: hby.headDirPath,
    });
    try {
      yield* provide(db);
    } finally {
      yield* db.close();
    }
  });
}

/** Borrow protocol owners for one enclosing command scope, closing inventory first. */
export function* openWallet(hby: Habery, registry: RegistryStore, exc: Exchanger): Operation<Wallet> {
  return new Wallet({ hby, registry, exc, db: yield* openInventory(hby) });
}

/** A runtime and the wallet its issuances are recorded in. */
export interface IssuanceHost {
  runtime: AgentRuntime;
  wallet: Wallet;
}

/**
 * A runtime that issues blinded credentials for the wallet beside `hby`, closed before that wallet.
 *
 * Its issuance owner stores the derivation coordinates of an update in the wallet before it anchors the update, so a
 * command that ends at any later moment leaves the credential disclosable.
 */
export function openIssuanceHost(hby: Habery, options: AgentRuntimeOptions): Operation<IssuanceHost> {
  return resource(function*(provide) {
    const db = yield* openInventory(hby);
    const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock, {
      ...options,
      operationStores: { ...options.operationStores, derived: new WalletDerivedUpdates(db) },
    });
    try {
      yield* provide({ runtime, wallet: new Wallet({ hby, registry: runtime.acdc!.store, exc: runtime.exc, db }) });
    } finally {
      yield* runtime.close();
    }
  });
}
