import { expect } from "chai";
import { Router } from "express";
import consentRouter from "../routes/consent";
import usersRouter from "../routes/users";
import participantsRouter from "../routes/participants";
import dataExchangeRouter from "../routes/dataExchange";
import guardianshipRouter from "../routes/guardianship";

const routers: Record<string, Router> = {
  "/consents": consentRouter,
  "/users": usersRouter,
  "/participants": participantsRouter,
  "/data-exchange": dataExchangeRouter,
  "/guardianship": guardianshipRouter,
};

describe("Route handlers", () => {
  // Express treats any function with 4 parameters as an error handler and
  // silently skips it on normal requests, so the route answers 404.
  it("should not register a 4-argument function as a route handler", () => {
    const offending: string[] = [];

    for (const [prefix, router] of Object.entries(routers)) {
      for (const layer of router.stack) {
        if (!layer.route) continue;
        for (const handler of layer.route.stack) {
          if (handler.handle.length > 3) {
            offending.push(
              `${handler.method.toUpperCase()} ${prefix}${
                layer.route.path
              } -> ${handler.handle.name || "anonymous"}`
            );
          }
        }
      }
    }

    expect(offending).to.deep.equal([]);
  });
});
