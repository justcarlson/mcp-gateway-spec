#!/usr/bin/env node
import { NodeFileSystem, NodeHttpClient, NodePath } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { runCli } from "./cli.mts";

const runtimeLayer = Layer.mergeAll(NodeHttpClient.layerNodeHttp, NodeFileSystem.layer, NodePath.layer);

const program = runCli(process.argv.slice(2)).pipe(
  Effect.provide(runtimeLayer),
  Effect.tap((result) =>
    Effect.sync(() => {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    }),
  ),
);

void Effect.runPromise(program);
