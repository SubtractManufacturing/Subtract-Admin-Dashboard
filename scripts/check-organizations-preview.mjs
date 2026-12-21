// Smoke tests for the synthetic loopback harness only.
import assert from "node:assert/strict";
for (const [origin, unlocked] of [
  ["http://127.0.0.1:3911", false],
  ["http://127.0.0.2:3912", true],
]) {
  for (const role of ["Admin", "Dev", "User"]) {
    const login = await fetch(origin + "/__role/" + role, {
      redirect: "manual",
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    async function request(path, status, fields) {
      const response = await fetch(origin + path, {
        headers: { cookie },
        redirect: "manual",
        ...(fields
          ? { method: "POST", body: new URLSearchParams(fields) }
          : {}),
      });
      const body = await response.text();
      assert.equal(
        response.status,
        status,
        [role, path, fields?.intent].join(" "),
      );
      return body.split("</head>").at(-1).split("<script")[0];
    }
    const customers = await request("/customers", 200);
    const vendors = await request("/vendors", 200);
    const elevated = role !== "User";
    assert.equal(customers.includes("Find duplicates"), unlocked && elevated);
    assert.equal(vendors.includes("Find duplicates"), unlocked && elevated);
    await request("/cutover", elevated ? 200 : 403);
    const mergeStatus = !elevated ? 403 : unlocked ? 200 : 409;
    await request("/customers/merge", mergeStatus);
    for (const intent of ["merge", "mergeContacts"])
      await request(
        "/customers/merge",
        mergeStatus === 200 ? 400 : mergeStatus,
        { intent },
      );
    for (const [kind, list, second] of [
      ["customers", customers, "addVendorAccount"],
      ["vendors", vendors, "addCustomerAccount"],
    ]) {
      const detail = list.match(new RegExp("/" + kind + "/[0-9a-f-]{36}"))?.[0];
      assert.ok(detail, kind + " detail link missing");
      await request(detail, 200);
      if (!unlocked) {
        for (const intent of [
          "addContact",
          "updateContact",
          "removeContact",
          "setPrimaryContact",
          "addAddress",
          "updateAddress",
          "archiveAddress",
          "setDefaultShipping",
          "setBillingAddress",
          second,
        ])
          await request(detail, 409, { intent });
        for (const field of ["website", "organizationPhone"])
          await request(detail, 409, { intent: "update", [field]: "locked" });
      }
    }
    for (const path of ["/crm", "/quotes/1", "/orders/O-101"]) {
      const html = await request(path, 200);
      assert.ok(html.includes("Northline Tools"), path);
      if (path !== "/crm") assert.ok(html.includes("Aluminum fixture"), path);
    }
    console.log(origin, role, "passed");
  }
}
