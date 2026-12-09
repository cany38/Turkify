import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.join(here, "../ios/App/App/Turkify");

function readNative(name) {
  return fs.readFileSync(path.join(nativeRoot, name), "utf8");
}

function section(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing section start: ${start}`);
  const to = end === undefined ? source.length : source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return source.slice(from, to);
}

test("iOS native file-name gates accept every local video container", () => {
  const support = readNative("TurkifySupport.swift");
  const audioExtensions = section(support, "static let audioExtensions", "]");
  for (const ext of [".mp4", ".mkv", ".mov", ".webm"]) {
    assert.ok(audioExtensions.includes(`"${ext}"`), `audioExtensions is missing ${ext}`);
  }
  const gate = section(
    support,
    "static func safePulledAudioFileName",
    "/// Plain image file name only",
  );
  assert.match(gate, /audioExtensions\.contains\(ext\)/);
});

test("iOS native delete removes the video file and its metadata record", () => {
  const storage = readNative("TurkifyStorage.swift");
  const deleteTrack = section(storage, "func deleteTrack", "// MARK: - Shared settings");
  assert.match(deleteTrack, /safePulledAudioFileName\(fileName\)/);
  assert.match(deleteTrack, /removeItem\(at: audio\)/);
  assert.match(deleteTrack, /metadata\.removeValue\(forKey: safeName\)/);
  assert.match(deleteTrack, /writeAtomically\(metaURL\(\)/);

  const listTracks = section(storage, "func listTracks", "func metaSnapshot");
  assert.match(listTracks, /contentsOfDirectory/);
  assert.match(listTracks, /isAudioExtension/);
});

test("iOS native plugin routes media delete through the same video-capable path", () => {
  const plugin = readNative("TurkifyPlugin.swift");
  assert.ok(plugin.includes('case ("/api/media/delete", "POST")'));
  const route = section(plugin, 'case ("/api/media/delete", "POST")', "case (");
  assert.match(route, /deleteTrack\(/);
  const mediaSave = section(plugin, "private func mediaSave", "private func sanitizeMusicFileName");
  assert.match(mediaSave, /audioExtensions\.contains\(ext\)/);
});