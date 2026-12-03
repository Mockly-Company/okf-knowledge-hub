# Chat Window Detach Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal:** Move desktop chat and its unsent draft into one window per workspace, without changing the main view when reopening that window.

**Architecture:** The main shell remembers the last non-chat route. Tauri focuses existing windows without opening a second one. A scoped, in-memory native relay holds draft data and acknowledges transfers; neither settings nor the chat API carries draft data.

**Tech Stack:** React Router, Tauri, Rust, Vitest.

**Spec:** [Chat window detach](../specs/2026-12-03-chat-window-detach-design.md).

## Global Constraints

- Keep the original draft intact until the receiver acknowledges it.
- Do not change the mobile PWA or the chat server. Do not automatically send anything.
- Keep drafts separate by account and workspace. No payload in URLs or persistent settings.

## Review Focus

- No previous route falls back to Dashboard; return to a route with query parameters unchanged.
- Missing window navigates to the main chat, not a new pop-out.
- Failed open or handoff leaves the original draft unchanged.
- Acknowledgment and cancellation are ordered so one side owns the draft.
- Drafts survive closing and reopening a chat window in the same app session, not app restart.

### Task 1: Desktop routing and window focus

- [x] Cover route return and existing-window focus with React regression tests.
- [x] Implement a focus-only Tauri command, sidebar routing, and main shell return tracking.
- [x] Verify the existing main-window chat path when there is no separate window; keep the PWA on its existing route path.

### Task 2: Relay unsent drafts

- [x] Cover text, mention ranges, file bytes, image previews, cancelled receipts, and restore scope.
- [x] Add the native relay and integrate receipt, acknowledgment, and restore with the chat composer and window lifecycle.
- [x] Run the targeted tests, TypeScript build, and native checks.
- [x] Verify the full window-switch flow in an isolated desktop run.
