import { test, expect } from "bun:test";
import { baseName, joinPath, parentPath } from "./format";

test("parentPath walks up POSIX paths", () => {
  expect(parentPath("/home/user/docs")).toBe("/home/user");
  expect(parentPath("/home/user/")).toBe("/home");
  expect(parentPath("/home")).toBe("/");
  expect(parentPath("/")).toBe("/");
  expect(parentPath("")).toBe("/");
});

test("parentPath stays on the drive and stops at its root", () => {
  expect(parentPath("D:\\media\\films")).toBe("D:\\media");
  expect(parentPath("D:\\media\\")).toBe("D:\\");
  expect(parentPath("D:\\media")).toBe("D:\\");
  expect(parentPath("D:/media/films")).toBe("D:/media");
  expect(parentPath("D:\\")).toBe("D:\\");
  expect(parentPath("D:")).toBe("D:\\");
});

test("parentPath stops at the share of a UNC path", () => {
  expect(parentPath("\\\\nas\\media\\films\\new")).toBe("\\\\nas\\media\\films");
  expect(parentPath("\\\\nas\\media\\films")).toBe("\\\\nas\\media\\");
  expect(parentPath("\\\\nas\\media\\")).toBe("\\\\nas\\media\\");
});

test("joinPath uses the separator of the directory", () => {
  expect(joinPath("/", "etc")).toBe("/etc");
  expect(joinPath("/srv/", "www")).toBe("/srv/www");
  expect(joinPath("D:\\", "films")).toBe("D:\\films");
  expect(joinPath("D:\\media", "films")).toBe("D:\\media\\films");
  expect(joinPath("\\\\nas\\media\\", "films")).toBe("\\\\nas\\media\\films");
});

test("baseName returns the last component", () => {
  expect(baseName("/srv/www/")).toBe("www");
  expect(baseName("D:\\media\\films")).toBe("films");
});

test("a backslash in a POSIX file name is not a separator", () => {
  expect(parentPath("/srv/a\\b")).toBe("/srv");
  expect(joinPath("/srv/a\\b", "c")).toBe("/srv/a\\b/c");
  expect(baseName("/srv/a\\b")).toBe("a\\b");
});

test("SFTP paths of a Windows OpenSSH server lead up to its drive list", () => {
  expect(parentPath("/C:/Users")).toBe("/C:");
  expect(parentPath("/C:")).toBe("/");
  expect(joinPath("/D:", "films")).toBe("/D:/films");
});
