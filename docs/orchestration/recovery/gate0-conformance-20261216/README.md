# Gate 0 conformance recovery snapshot

This directory is an exact current-state recovery point for the final isolated Gate 0 conformance fixtures and runtime contract test. It is not a pre-edit snapshot.

To restore the fixture checkpoint from the repository root:

```sh
cp docs/orchestration/recovery/gate0-conformance-20261216/gate0-*.mjs scripts/conformance/
cp docs/orchestration/recovery/gate0-conformance-20261216/open-code-runtime.test.ts scripts/tests/
```

Verify the stored copies with `sha256sum -c docs/orchestration/recovery/gate0-conformance-20261216/SHA256SUMS.txt`. The checksum manifest excludes itself and this README.
