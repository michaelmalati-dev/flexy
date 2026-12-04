// A document store where another person's request lands at a chosen moment:
// `before.<read>` runs once, just before the next call to that read, so a
// twin request can commit between this request's reads (LED-12).

import { InMemoryDocumentStore } from "../src";

type Hook = () => Promise<unknown>;

export class RacyStore extends InMemoryDocumentStore {
  before: { openItems?: Hook | undefined; loadDocument?: Hook | undefined } = {};

  private async fire(name: "openItems" | "loadDocument") {
    const f = this.before[name];
    this.before[name] = undefined;
    if (f) await f();
  }

  override async openItems(...args: Parameters<InMemoryDocumentStore["openItems"]>) {
    await this.fire("openItems");
    return super.openItems(...args);
  }

  override async loadDocument(...args: Parameters<InMemoryDocumentStore["loadDocument"]>) {
    await this.fire("loadDocument");
    return super.loadDocument(...args);
  }
}
