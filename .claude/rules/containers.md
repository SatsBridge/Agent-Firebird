---
paths:
  - "docker-compose.yml"
  - "**/Dockerfile"
  - "**/*.sh"
---

# Containers

- Pin every image by digest. Write the tag in a comment above it.
- Verify every downloaded binary against its published SHA-256.
- Secrets go in `file:` compose secrets. Never in argv, `environment:` or images.
- Services: `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`,
  ports on `127.0.0.1` only.
- A wallet service and a chain-data service do not share a network.
- After a change, run the stack under a separate project name
  (`docker compose -p <name>-smoke`) and remove it with `down -v`.
