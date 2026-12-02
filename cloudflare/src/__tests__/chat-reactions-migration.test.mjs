import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const migrationsDir = new URL("../../migrations/", import.meta.url);
const migrations = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();

function applyMigrations(db, files) {
  for (const file of files) {
    const sql = readFileSync(new URL(file, migrationsDir), "utf8");
    db.exec(`BEGIN;\n${sql}\nCOMMIT;`);
  }
}

describe("chat reactions database upgrade", () => {
  let db;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    applyMigrations(db, migrations.filter((name) => name < "0007"));
    db.exec(`
      INSERT INTO chat_messages
        (id, workspace_id, installation_id, author_id, author_login, author_avatar_url, body, created_at)
      VALUES
        ('msg-1', 'workspace-1', 1, 10, 'alice', '', 'hello', '2026-01-01'),
        ('msg-2', 'workspace-1', 1, 10, 'alice', '', 'hello again', '2026-01-02');
      INSERT INTO chat_reactions (message_id, emoji, user_id) VALUES ('msg-1', '👍', 10);
    `);
    applyMigrations(db, migrations.filter((name) => name >= "0007"));
  });

  afterEach(() => db?.close());

  it("preserves existing reactions and saves and removes additional emoji", () => {
    const add = db.prepare(`
      INSERT INTO chat_reactions (message_id, emoji, user_id) VALUES ('msg-1', ?, 10)
      ON CONFLICT(message_id, emoji, user_id) DO NOTHING
    `);
    const read = () => db.prepare("SELECT emoji FROM chat_reactions").all().map((row) => row.emoji);
    expect(read()).toEqual(["👍"]);
    add.run("🐈");
    add.run("👋🏽");
    add.run("🐈");
    expect(read()).toHaveLength(3);
    expect(read()).toEqual(expect.arrayContaining(["👍", "🐈", "👋🏽"]));
    db.prepare("DELETE FROM chat_reactions WHERE message_id = 'msg-1' AND emoji = ? AND user_id = 10").run("🐈");
    expect(read()).toHaveLength(2);
    expect(read()).toEqual(expect.arrayContaining(["👍", "👋🏽"]));
  });

  it("cleans up reactions on both soft and hard message deletion", () => {
    db.exec("INSERT INTO chat_reactions (message_id, emoji, user_id) VALUES ('msg-2', '🙌', 10)");
    db.exec("UPDATE chat_messages SET deleted_at = '2026-01-03' WHERE id = 'msg-1'");
    expect(db.prepare("SELECT message_id FROM chat_reactions").all()).toEqual([{ message_id: "msg-2" }]);
    db.exec("DELETE FROM chat_messages WHERE id = 'msg-2'");
    expect(db.prepare("SELECT message_id FROM chat_reactions").all()).toEqual([]);
  });
});
