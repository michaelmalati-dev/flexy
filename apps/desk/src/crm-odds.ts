// The fixed odds for each open stage, in whole percent (decision 18). The same
// numbers as STAGE_ODDS in packages/desk/src/crm.ts; apps/desk/test/crm-odds.test.ts
// keeps the two equal.
export const STAGE_ODDS = { lead: 20, demo: 40, trial: 50, proposal: 70 } as const;
