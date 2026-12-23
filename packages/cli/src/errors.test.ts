import { describe, expect, test } from "bun:test";
import { EXIT, readFailure } from "./errors.js";

const thrown = (props: object) => Object.assign(new Error("Use viewLocalFalconAccountInformation."), props);

describe("readFailure", () => {
  test("takes the message from the API, not from the error text", () => {
    expect(readFailure(thrown({ status: 400, serverMessage: "Bad grid." }))).toEqual({
      message: "Bad grid.",
      exit: EXIT.apiFailure,
      settled: true,
      apiText: "Bad grid.",
    });
    expect(readFailure(thrown({ status: 418 })).message).toBe("The request was refused (HTTP 418).");
    expect(readFailure(thrown({})).message).toBe("The request to Local Falcon failed.");
  });

  test.each([
    [{ status: 302 }, false],
    [{ status: 401, unreadable: true }, false],
    [{ status: 503 }, false],
    [{ code: "ECONNRESET" }, false],
    [{ code: "ENOTFOUND" }, true],
    [{ status: 200 }, true],
  ])("%o is settled: %p", (props, settled) => {
    expect(readFailure(thrown(props)).settled).toBe(settled);
  });

  test("does not settle a server error whose body claims otherwise", () => {
    expect(readFailure(thrown({ status: 400, httpStatus: 503 })).settled).toBe(false);
    expect(readFailure(thrown({ status: 400, httpStatus: 400 })).settled).toBe(true);
  });

  test("handles a value that is not an error", () => {
    expect(readFailure(undefined).settled).toBe(false);
  });
});
