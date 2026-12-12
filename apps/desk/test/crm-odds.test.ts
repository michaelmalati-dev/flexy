import { describe, expect, it } from "vitest";
import { STAGE_ODDS as server } from "@flexy/desk";
import { STAGE_ODDS as screen } from "../src/crm-odds";

describe("the Forecast card's odds", () => {
  it("are the server's fixed odds per stage (decision 18)", () => {
    expect(screen).toEqual(server);
  });
});
