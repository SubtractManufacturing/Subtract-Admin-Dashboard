import { describe, expect, it } from "vitest";

import { formatFileSize, getFileExtension, getFileType, isLargeFile, isViewableFile } from "./file-utils";
import {
  classifyPartSourceFile,
  contentTypeForDrawingFileName,
  isCadSourceFile,
  isDrawingSourceFile,
} from "./part-source-files";

describe("which viewer opens a file", () => {
  it.each([
    ["drawing.PDF", undefined, "pdf"],
    ["photo.jpeg", "application/octet-stream", "image"],
    ["renamed.txt", "application/pdf", "pdf"],
    ["notes", "text/x-log", "text"],
    ["clip.MOV", undefined, "video"],
    ["memo.m4a", undefined, "audio"],
    ["PHOTO", "IMAGE/PNG", "image"],
    ["part.step", undefined, "unknown"],
    ["archive.zip", "application/zip", "unknown"],
    ["README", undefined, "unknown"],
  ])("%s (%s) is %s", (name, mime, type) => {
    expect(getFileType(name, mime)).toEqual({ type, canView: type !== "unknown" });
    expect(isViewableFile(name, mime)).toBe(type !== "unknown");
  });

  it("takes the last extension only", () => {
    expect(getFileExtension("part.step.pdf")).toBe("pdf");
    expect(getFileExtension("none")).toBe("");
  });
});

describe("file sizes", () => {
  it.each([
    [0, "0 Bytes"],
    [1, "1 Bytes"],
    [1023, "1023 Bytes"],
    [1024, "1 KB"],
    [1536, "1.5 KB"],
    [10 * 1024 * 1024, "10 MB"],
    [2.25 * 1024 ** 3, "2.25 GB"],
  ])("%d is %s", (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });

  it("calls only files above 100 MB large", () => {
    expect([isLargeFile(100 * 1024 * 1024), isLargeFile(100 * 1024 * 1024 + 1)]).toEqual([false, true]);
  });
});

describe("customer files attached to a part", () => {
  it.each([
    ["bracket.STEP", "cad_brep"],
    ["bracket.v2.stp", "cad_brep"],
    ["C:\\jobs\\bracket.igs", "cad_brep"],
    ["mesh.glb", "cad_mesh"],
    ["bracket.sldprt", "cad_other"],
    ["bracket.x_t", "cad_other"],
    ["print.pdf", "drawing"],
    ["photo.HEIC", "drawing"],
    ["flat.dxf", "drawing"],
    ["quote.xlsx", "unknown"],
    ["folder.step/readme", "unknown"],
    [".step", "unknown"],
    ["step", "unknown"],
    ["", "unknown"],
  ])("%j is %s", (name, kind) => {
    expect(classifyPartSourceFile(name)).toBe(kind);
    expect(isCadSourceFile(name)).toBe(kind.startsWith("cad"));
    expect(isDrawingSourceFile(name)).toBe(kind === "drawing");
  });

  it.each([
    ["a.PDF", "application/pdf"],
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
    ["a.jpeg", "image/jpeg"],
    ["a.webp", "image/webp"],
    ["a.dwg", "application/acad"],
    ["a.dxf", "application/dxf"],
    ["a.exe", "application/octet-stream"],
  ])("serves %s as %s", (name, type) => {
    expect(contentTypeForDrawingFileName(name)).toBe(type);
  });
});
