import { connectorContract } from "../support/connector-contract.js";
import { PERSON, TOKEN, fakeFetch, jsonRes, make } from "./helpers.js";

const server = () => fakeFetch([
  (c) => (c.url.endsWith("/rest/posts") ? jsonRes(201, {}, { "x-restli-id": "urn:li:share:1" }) : undefined),
  (c) => (c.url.endsWith("/v2/userinfo") ? jsonRes(200, { sub: PERSON }) : undefined),
]);

connectorContract("linkedin", () => make({ fetch: server().fetch }), { secretValues: [TOKEN], idempotentRepeat: true });
