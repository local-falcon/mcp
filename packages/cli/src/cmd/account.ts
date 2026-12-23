import { fetchLocalFalconAccountInfo } from "../../../../localfalcon.js";
import { callApi } from "../api.js";
import type { Command, Io } from "../commands.js";
import { getApiKey } from "../config.js";
import { CliError, EXIT } from "../errors.js";
import { emit } from "../output.js";

export type Account = { email?: string; package?: string; credits: number };

/** Reads the account a key belongs to, which also shows that the key works. */
export async function getAccount(io: Pick<Io, "sleep" | "after">, key: string): Promise<Account> {
  const reply = await callApi(io, () => fetchLocalFalconAccountInfo(key));
  const credits = reply?.data?.credits?.total_usable_credits;
  if (typeof credits !== "number") {
    throw new CliError("Local Falcon sent an account reply that could not be read.", EXIT.apiFailure);
  }
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  // `package` is an empty list for an account without a plan.
  return { email: text(reply.data.email), package: text(reply.data.package?.name), credits };
}

export const accountCommand: Command = {
  path: ["account"],
  summary: "Show your plan and credits",
  options: {},
  examples: ["localfalcon account", "localfalcon account --json"],
  menu: "Account",
  async run(ctx) {
    const account = await getAccount(ctx.io, getApiKey(ctx.io).key);
    const row = { plan: account.package ?? null, credits: account.credits };
    await emit(ctx, row, { rows: [row], columns: Object.keys(row) });
  },
};
