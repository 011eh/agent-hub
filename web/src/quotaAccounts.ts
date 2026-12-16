import type { AccountLimits } from "./model.ts";

export type SharedLimits = AccountLimits & { machines: string[] };

/** Reports carry no account id. Machines signed in to one account see the same weekly window end. */
const sameAccount = (a: AccountLimits, b: AccountLimits) => a.kind === b.kind && !!a.secondary?.resetsAt && !!b.secondary?.resetsAt &&
  Math.abs(Date.parse(a.secondary.resetsAt) - Date.parse(b.secondary.resetsAt)) < 60_000;

/** One entry per account with the latest report, listing every machine that reported it. */
export function sharedLimits(reports: AccountLimits[]): SharedLimits[] {
  const accounts: SharedLimits[] = [];
  for (const report of reports) {
    const index = accounts.findIndex(account => sameAccount(account, report));
    if (index < 0) { accounts.push({ ...report, machines: [report.machine] }); continue; }
    const account = accounts[index];
    const machines = [...new Set([...account.machines, report.machine])];
    accounts[index] = Date.parse(report.updatedAt) > Date.parse(account.updatedAt) ? { ...report, machines } : { ...account, machines };
  }
  return accounts;
}
