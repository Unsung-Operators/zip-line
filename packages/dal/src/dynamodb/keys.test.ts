import { describe, expect, it } from "vitest";
import { belongsToTenant, childSortKey, systemKey, tenantKey } from "./keys.js";

describe("DynamoDB key conventions", () => {
  it("builds tenant-prefixed partition keys", () => {
    expect(tenantKey("space1", "Thread", "t9")).toBe("T#space1#Thread#t9");
    expect(systemKey("Lock", "a:b")).toBe("SYS#Lock#a:b");
    expect(childSortKey("Message", "m1")).toBe("Message#m1");
  });

  it("rejects parts that could break out of their tenant", () => {
    expect(() => tenantKey("space1#Thread", "Thread", "t")).toThrow();
    expect(() => tenantKey("", "Thread", "t")).toThrow();
  });

  it("recognises only its own tenant's keys", () => {
    expect(belongsToTenant(tenantKey("s1", "Thread", "t"), "s1")).toBe(true);
    expect(belongsToTenant(tenantKey("s10", "Thread", "t"), "s1")).toBe(false);
    expect(belongsToTenant(systemKey("Lock", "s1"), "s1")).toBe(false);
  });
});
