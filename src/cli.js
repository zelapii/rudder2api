#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import { loadConfig } from "./config.js";
import { AccountStore } from "./accounts.js";
import { Metrics } from "./metrics.js";
import { RudderUpstream } from "./upstream.js";
import { loginToRudder } from "./login.js";

const HELP = `rudder2api

Usage:
  rudder2api                 start the gateway
  rudder2api --serve         start the gateway (explicit)
  rudder2api --login         sign in to rudder.chat and save the account
  rudder2api --login --email you@example.com [--password ...] [--label name]
  rudder2api --import        import a cookie header and save the account
  rudder2api --accounts      list saved accounts
  rudder2api --test [id]     test one account (id prefix or label) or all
  rudder2api --stats         show usage and estimated cost
  rudder2api --logs [n]      show the latest n request logs (default 20)
  rudder2api --help

Options:
  --email <email>     skip the email prompt (--login)
  --password <pass>   skip the password prompt (visible in shell history; prefer prompting)
  --label <name>      account label in the pool
  --proxy <url>       HTTP/SOCKS5 proxy for the account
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

async function verifyAccount(cfg, store, account) {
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
}

function saveAccount(cfg, { label, cookies, proxy }) {
  const store = new AccountStore(cfg.dataDir);
  const account = store.add({ label, cookies, proxy });
  console.log(`Saved account ${account.id.slice(0, 8)} (${account.label}) in ${cfg.dataDir}`);
  return { store, account };
}

/**
 * @param {{ email?: string, password?: string, label?: string, proxy?: string }} opts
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
  let saved = null;
  try {
    const { cookies } = await loginToRudder(cfg, { email, password });
    saved = saveAccount(cfg, { label: opts.label || email, cookies, proxy: opts.proxy });
    await verifyAccount(cfg, saved.store, saved.account);
  } catch (err) {
    console.error(`Login failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    saved?.store.persistNow();
  }
}

/**
 * @param {{ label?: string, proxy?: string }} opts
 */
async function runImport(opts) {
  const cfg = loadConfig();
  const label = opts.label || (await prompt("Label: "));
  const cookies = await promptHidden("Cookie header: ");
  if (!cookies) {
    console.error("Cookie header is required.");
    process.exitCode = 2;
    return;
  }
  const saved = saveAccount(cfg, { label: label || "account", cookies, proxy: opts.proxy });
  try {
    await verifyAccount(cfg, saved.store, saved.account);
  } finally {
    saved.store.persistNow();
  }
}

/**
 * @param {string | undefined} target
 */
async function runTest(target) {
  const cfg = loadConfig();
  const store = new AccountStore(cfg.dataDir);
  const all = store.list();
  const accounts = target
    ? all.filter((a) => a.id.startsWith(target) || a.label === target)
    : all;
  if (!accounts.length) {
    console.error(target ? `No account matches "${target}".` : "No accounts saved.");
    process.exitCode = 2;
    return;
  }
  try {
    for (const account of accounts) {
      console.log(`${account.label} [${account.id.slice(0, 8)}]:`);
      await verifyAccount(cfg, store, account);
    }
  } finally {
    store.persistNow();
  }
}

async function runStats() {
  const cfg = loadConfig();
  const metrics = new Metrics(cfg.dataDir, { pricing: cfg.pricing });
  const snapshot = metrics.snapshot();
  const t = snapshot.totals;
  console.log(
    `requests=${t.requests} prompt_tokens=${t.prompt_tokens} completion_tokens=${t.completion_tokens} images=${t.images} errors=${t.errors} cost=$${t.cost.toFixed(4)}`,
  );
  for (const m of snapshot.byModel) {
    console.log(
      `  model ${m.model}: ${m.requests} req, ${m.prompt_tokens + m.completion_tokens} tok, ${m.images} img, $${m.cost.toFixed(4)}`,
    );
  }
  for (const a of snapshot.byAccount) {
    console.log(
      `  account ${a.account}: ${a.requests} req, ${a.prompt_tokens + a.completion_tokens} tok, $${a.cost.toFixed(4)}`,
    );
  }

  const store = new AccountStore(cfg.dataDir);
  const account = store.pick();
  if (!account) {
    console.log("chat sessions: no account saved");
    return;
  }
  const upstream = new RudderUpstream(account, cfg, {
    onCookies: (setCookies) => store.mergeCookies(account.id, setCookies),
  });
  try {
    const data = await upstream.listSessions(AbortSignal.timeout(10_000));
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    console.log(`chat sessions: ${sessions.length}`);
    for (const item of sessions.slice(0, 5)) {
      const when = item.updated_at || item.created_at || "";
      console.log(`  ${item.title || "(untitled)"} · ${item.model || "?"}${when ? ` · ${when}` : ""}`);
    }
  } catch (err) {
    console.log(`chat sessions: unavailable (${err.message})`);
  } finally {
    store.persistNow();
  }
}

/** @param {number} limit */
function runLogs(limit) {
  const cfg = loadConfig();
  const metrics = new Metrics(cfg.dataDir, { pricing: cfg.pricing });
  for (const l of metrics.list({ limit })) {
    const err = l.error ? ` err=${l.error}` : "";
    console.log(
      `${new Date(l.ts).toISOString()} ${l.endpoint} ${l.model} ${l.account || "-"} ${l.status} in=${l.prompt_tokens} out=${l.completion_tokens} img=${l.images} $${l.cost.toFixed(4)} ${l.duration_ms}ms${err}`,
    );
  }
}

function runList() {
  const cfg = loadConfig();
  const store = new AccountStore(cfg.dataDir);
  const accounts = store.list();
  if (!accounts.length) {
    console.log("No accounts saved.");
    return;
  }
  for (const account of accounts) {
    const state = account.disabled ? "disabled" : "enabled";
    const proxy = account.proxy ? ` proxy=${account.proxy}` : "";
    console.log(
      `${account.label} [${account.id.slice(0, 8)}] ${state} health=${account.health.status} cookies=${Object.keys(account.cookies).length}${proxy}`,
    );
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
    proxy: option(args, "--proxy"),
  });
} else if (flag(args, "--import")) {
  await runImport({
    label: option(args, "--label"),
    proxy: option(args, "--proxy"),
  });
} else if (flag(args, "--accounts")) {
  runList();
} else if (flag(args, "--test")) {
  await runTest(option(args, "--test"));
} else if (flag(args, "--stats")) {
  await runStats();
} else if (flag(args, "--logs")) {
  const raw = option(args, "--logs");
  runLogs(/^\d+$/.test(raw || "") ? Number(raw) : 20);
} else {
  await import("./server.js");
}
