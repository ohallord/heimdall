# End-to-end / integration

The repo ships a process-level handshake smoke test:

```bash
# from repo root (hub must be buildable; script builds if needed)
./scripts/handshake-smoke.sh
```

The smoke test needs Linux `/proc`; on macOS use `./scripts/handshake-smoke-linux.sh` (Docker). There is no Compose-based end-to-end suite yet.
