# Examples

Each directory is a self-contained payload for a task bundle. Package one
with the CLI (auto-detects the build command), then move the bundle by
git, relay, or the web UI — see the top-level README.

```sh
# Rust → cargo build --release, collects target/release/*
node src/new-task.mjs --id build-rust-hello --from-dir examples/rust-hello --detect

# Go → go build ./...
node src/new-task.mjs --id build-go-hello --from-dir examples/go-hello --detect

# Node → explicit command (also what the live demo + tests use)
node src/new-task.mjs --id build-node-hello --from-dir examples/node-compile \
  --command "node build.mjs" --artifact "dist/*"
```

Local side must allowlist the command, e.g.:

```sh
node src/bridge.mjs once --repo <remote> --allow-exec \
  --allow-command "cargo build" --allow-command "go build" --allow-command "node build.mjs"
```
