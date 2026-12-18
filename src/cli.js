#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import { loadConfig } from "./config.js";
import { AccountStore } from "./accounts.js";
import { RudderUpstream } from "./upstream.js";
import { loginToRudder } from "./login.js";

const HELP = `rudder2api

Usage:
  rudder2api                 start the gateway
  rudder2api --serve         start the gateway (explicit)
  rudder2api --login         sign in to rudder.chat and save the account
  rudder2api --login --email you@example.com [--password ...] [--label name]
  rudder2api --help

Options for --login:
  --email <email>     skip the email prompt
  --password <pass>   skip the password prompt (visible in shell history; prefer prompting)
  --label <name>      account label in the pool
`;

function flag(args, name) {
  return args.includes(name);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** @param {string} question */
async function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** @param {string} question */
async function promptHidden(question) {
  if (!process.stdin.isTTY) return prompt(question);
  process.stdout.write(question);
  return await new Promise((resolve) => {
    let value = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

/**
 * @param {{ email?: string, password?: string, label?: string }} opts
 */
async function runLogin(opts) {
  const cfg = loadConfig();
  const email = opts.email || (await prompt("Email: "));
  const password = opts.password || (await promptHidden("Password: "));
  if (!email || !password) {
    console.error("Email and password are required.");
    process.exitCode = 2;
    return;
  }

  console.log(`Signing in to ${cfg.upstream} as ${email} …`);
  /** @type {AccountStore | null} */
  let store = null;
  try {
    const { cookies } = await loginToRudder(cfg, { email, password });
    store = new AccountStore(cfg.dataDir);
    const account = store.add({ label: opts.label || email, cookies });
    console.log(`Saved account ${account.id.slice(0, 8)} (${account.label}) in ${cfg.dataDir}`);

    const upstream = new RudderUpstream(account, cfg, {
      onCookies: (setCookies) => store.mergeCookies(account.id, setCookies),
    });
    try {
      const profile = await upstream.me();
      const user = profile?.user || profile;
      const summary = {
        id: user?.id ?? null,
        email: user?.email ?? null,
        name: user?.name ?? user?.display_name ?? null,
      };
      store.markTest(account, { ok: true, user: summary });
      console.log(`Session OK${summary.email ? ` · ${summary.email}` : ""}`);
    } catch (err) {
      store.markTest(account, { ok: false, error: err.message });
      console.error(`Cookies saved, but the session test failed: ${err.message}`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Login failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    store?.persistNow();
  }
}

const args = process.argv.slice(2);
if (flag(args, "--help") || flag(args, "-h")) {
  console.log(HELP);
} else if (flag(args, "--login")) {
  await runLogin({
    email: option(args, "--email"),
    password: option(args, "--password"),
    label: option(args, "--label"),
  });
} else {
  await import("./server.js");
}
