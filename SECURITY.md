# Security Policy

## Supported Version
Only the latest commit on the `main` branch is actively supported with security updates.

## Reporting a Vulnerability
Please report suspected security issues privately by opening a private security advisory on GitHub rather than posting public issues with exploit details. Include reproduction steps and affected endpoints or files.

## Secret & API Key Handling
- `GEMINI_API_KEY` is strictly server-side only (read inside `lib/llm.ts` for `POST /api/agent`) and is never exposed in client bundles or `NEXT_PUBLIC_` variables.
- All user inputs and persisted client state are validated with Zod (`lib/schema.ts`, `lib/workspace-schema.ts`).
