import { describe, expect, it } from "vitest";
import { EMPTY_SHA256, presignUrl, sha256Hex, signRequest, uriEncode } from "../../../../src/modules/social/media/r2/sigv4.js";

// Worked examples from the AWS S3 documentation ("Authenticating Requests: Using the Authorization Header (AWS
// Signature Version 4)" and "...Using Query Parameters"). The example credentials are published by AWS, not real.
const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const scope = { region: "us-east-1", service: "s3" };
const nowMs = Date.UTC(2013, 4, 24, 0, 0, 0);
const host = "examplebucket.s3.amazonaws.com";
const sigOf = (headers: Record<string, string>): string => /Signature=([0-9a-f]{64})$/.exec(headers["authorization"]!)![1]!;

describe("SigV4 against the AWS documentation examples", () => {
  it("GET Object with a Range header", () => {
    const headers = signRequest({ ...creds, ...scope, method: "GET", url: new URL(`https://${host}/test.txt`), headers: { Range: "bytes=0-9" }, payloadHash: EMPTY_SHA256, nowMs });
    expect(headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("PUT Object with a body, a Date header, an encoded key and a storage class", () => {
    const body = "Welcome to Amazon S3.";
    expect(sha256Hex(body)).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const headers = signRequest({
      ...creds, ...scope, method: "PUT", url: new URL(`https://${host}/test$file.text`),
      headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payloadHash: sha256Hex(body), nowMs,
    });
    expect(sigOf(headers)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
    expect(headers["authorization"]).toContain("SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class");
  });

  it("GET Bucket lifecycle (sub-resource without a value)", () => {
    const headers = signRequest({ ...creds, ...scope, method: "GET", url: new URL(`https://${host}/?lifecycle`), payloadHash: EMPTY_SHA256, nowMs });
    expect(sigOf(headers)).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
  });

  it("GET Bucket (List Objects) with sorted query parameters", () => {
    const headers = signRequest({ ...creds, ...scope, method: "GET", url: new URL(`https://${host}/?max-keys=2&prefix=J`), payloadHash: EMPTY_SHA256, nowMs });
    expect(sigOf(headers)).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  it("presigned GET URL (query-string auth, 24 h)", () => {
    const url = presignUrl({ ...creds, ...scope, method: "GET", url: new URL(`https://${host}/test.txt`), expiresSeconds: 86400, nowMs });
    expect(url).toBe(
      `https://${host}/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request` +
      "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("uriEncode follows RFC 3986 as AWS requires", () => {
    expect(uriEncode("a b/c~d_e-f.g")).toBe("a%20b%2Fc~d_e-f.g");
    expect(uriEncode("a/b", false)).toBe("a/b");
    expect(uriEncode("é")).toBe("%C3%A9");
  });
});
