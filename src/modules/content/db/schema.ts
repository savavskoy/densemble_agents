import type { Db } from "./db.js";

/** Ordered migrations; each runs once, in one transaction. Never edit a released one, append. */
const MIGRATIONS: readonly string[] = [
  `
  create table spaces (
    id text primary key,
    name text not null,
    kind text not null check (kind in ('simple', 'team')),
    final_review boolean not null default true,
    created_at bigint not null
  );
  create table members (
    space_id text not null references spaces(id) on delete cascade,
    email text not null,
    name text not null,
    added_at bigint not null,
    removed_at bigint,
    primary key (space_id, email)
  );
  create table space_agents (
    space_id text not null references spaces(id) on delete cascade,
    agent_id text not null,
    primary key (space_id, agent_id)
  );
  create table space_accounts (
    space_id text not null references spaces(id) on delete cascade,
    account text not null,
    label text not null,
    network text not null,
    primary key (space_id, account)
  );
  create table ideas (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    title text not null,
    body text not null default '',
    source text not null default '',
    author text not null,
    state text not null default 'open' check (state in ('open', 'set_aside', 'done')),
    proposed jsonb not null default '[]',
    created_at bigint not null,
    updated_at bigint not null
  );
  create index ideas_space on ideas(space_id);
  create table materials (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    idea_id text not null references ideas(id) on delete cascade,
    name text not null,
    mime text not null,
    kind text not null,
    bytes bigint not null,
    sha256 text not null,
    file text not null,
    added_by text not null,
    created_at bigint not null
  );
  create table posts (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    idea_id text not null references ideas(id) on delete cascade,
    account text not null,
    format text not null default 'post',
    col text not null check (col in ('drafts', 'work', 'ready', 'final', 'approved', 'scheduled', 'published')),
    version int not null default 1,
    at bigint,
    publish_state text check (publish_state in ('waiting', 'handed', 'due', 'missed', 'failed')),
    social_id text,
    code text,
    url text,
    published_at bigint,
    published_by text,
    created_at bigint not null,
    updated_at bigint not null
  );
  create index posts_space on posts(space_id, col);
  create table checklist (
    id text primary key,
    idea_id text not null references ideas(id) on delete cascade,
    post_id text references posts(id) on delete cascade,
    description text not null,
    assignee text,
    expects text check (expects in ('video', 'photo', 'audio', 'file')),
    slot int,
    done boolean not null default false,
    material_id text references materials(id) on delete set null,
    position int not null,
    created_at bigint not null
  );
  create table post_versions (
    post_id text not null references posts(id) on delete cascade,
    n int not null,
    text text not null,
    media jsonb not null default '[]',
    author text not null,
    note text not null default '',
    created_at bigint not null,
    primary key (post_id, n)
  );
  create table approvals (
    id text primary key,
    post_id text not null references posts(id) on delete cascade,
    version int not null,
    step text not null check (step in ('team', 'owner')),
    by text not null,
    via text,
    at bigint not null,
    cleared_at bigint
  );
  create table comments (
    id text primary key,
    post_id text references posts(id) on delete cascade,
    idea_id text references ideas(id) on delete cascade,
    author text not null,
    text text not null,
    for_agent boolean not null default false,
    seen_at bigint,
    created_at bigint not null
  );
  `,
  // 2026-12-12: a post covers several networks of its space, each with its own text (mockup tabs).
  `
  alter table posts add column title text not null default '';
  alter table posts add column why text not null default '';
  create table post_targets (
    post_id text not null references posts(id) on delete cascade,
    account text not null,
    position int not null,
    "on" boolean not null default true,
    state text check (state in ('waiting', 'handed', 'due', 'missed', 'failed', 'published')),
    social_id text,
    code text,
    url text,
    published_at bigint,
    published_by text,
    primary key (post_id, account)
  );
  insert into post_targets (post_id, account, position, "on", state, social_id, code, url, published_at, published_by)
    select id, account, 0, true, case when col = 'published' then 'published' else publish_state end, social_id,
      case when col = 'scheduled' then code end, url, published_at, published_by from posts;
  alter table post_versions add column texts jsonb not null default '{}';
  update post_versions v set texts = jsonb_build_object(p.account, v.text) from posts p where p.id = v.post_id;
  update posts p set title = left(split_part(v.text, E'\n', 1), 120) from post_versions v where v.post_id = p.id and v.n = 1;
  alter table post_versions drop column text;
  alter table posts drop column account;
  alter table posts drop column publish_state;
  alter table posts drop column social_id;
  alter table posts drop column url;
  alter table posts drop column published_by;
  `,
  // 2026-12-13: memes an agent suggests for a post; not part of its media or versions until a person drags one in.
  `
  alter table posts add column memes jsonb not null default '[]';
  `,
  // 2026-12-17: networks of a post that go out as text only, without its media (FR-040).
  `
  alter table post_versions add column text_only jsonb not null default '[]';
  `,
  // 2026-12-20: quick commands of a space (FR-044); null shows the defaults (FR-048).
  `
  alter table spaces add column commands jsonb;
  `,
  // 2026-12-20: first comments (spec 014): one per network in a version, owed after the network is out, the column that
  // waits for them, and the module's own outbox of notices to the owner, so each is sent once across restarts.
  `
  alter table post_versions add column first_comments jsonb not null default '{}';
  alter table post_targets add column comment text check (comment in ('owed', 'added'));
  alter table posts drop constraint posts_col_check;
  alter table posts add constraint posts_col_check
    check (col in ('drafts', 'work', 'ready', 'final', 'approved', 'scheduled', 'comment', 'published'));
  create table notices (
    key text primary key,
    agent text,
    text text not null,
    created_at bigint not null,
    sent_at bigint
  );
  create index notices_unsent on notices(created_at) where sent_at is null;
  `,
  // 2026-12-21: planning queue and named approvers (spec 012). A simple space has no approval column: posts nobody
  // approved go back to In work. A team space has no final review: posts the team approved move on to the queue.
  // Members of a team space could approve before, so they start as approvers; the owner unmarks whoever should not.
  `
  alter table members add column approver boolean not null default false;
  update members set approver = true where space_id in (select id from spaces where kind = 'team');
  update posts set col = 'work', updated_at = (extract(epoch from now()) * 1000)::bigint where col in ('ready', 'final') and space_id in (select id from spaces where kind = 'simple');
  update posts set col = 'approved', updated_at = (extract(epoch from now()) * 1000)::bigint where col = 'final';
  alter table spaces drop column final_review;
  alter table posts drop constraint posts_col_check;
  alter table posts add constraint posts_col_check
    check (col in ('drafts', 'work', 'ready', 'approved', 'scheduled', 'comment', 'published'));
  `,
  // 2026-12-21: elephants (spec 015): themes of a space grouped into directions; an idea holds an ordered list of them,
  // the first is its main one, and its posts show them. Existing ideas start without elephants.
  `
  create table directions (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    name text not null,
    color text not null,
    position int not null,
    created_at bigint not null
  );
  create index directions_space on directions(space_id, position);
  create table elephants (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    name text not null,
    direction_id text references directions(id) on delete set null,
    archived boolean not null default false,
    fav_position int,
    created_at bigint not null,
    updated_at bigint not null
  );
  create index elephants_space on elephants(space_id);
  create table idea_elephants (
    idea_id text not null references ideas(id) on delete cascade,
    elephant_id text not null references elephants(id) on delete cascade,
    position int not null,
    primary key (idea_id, elephant_id)
  );
  create index idea_elephants_elephant on idea_elephants(elephant_id);
  `,
  // 2026-12-25: vertical videos (spec 018): a post's script (not part of a version), titles per network in a version,
  // the size and length of video materials, and the variants the agent edits from the materials.
  `
  alter table posts add column script text not null default '';
  alter table post_versions add column titles jsonb not null default '{}';
  alter table materials add column width int;
  alter table materials add column height int;
  alter table materials add column duration real;
  create table variants (
    id text primary key,
    post_id text not null references posts(id) on delete cascade,
    n int not null,
    state text not null check (state in ('rendering', 'ready', 'failed')),
    material_id text references materials(id) on delete set null,
    code text,
    request jsonb not null default '{}',
    note text not null default '',
    author text not null,
    created_at bigint not null,
    done_at bigint
  );
  create index variants_post on variants(post_id, n);
  `,
  // 2026-12-25: the board chat (spec 019): one per person per space, its session bumped by `/new`; never in `comments`,
  // which feed the agent's inbox.
  `
  create table board_chats (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    person text not null,
    session int not null default 1,
    created_at bigint not null,
    unique (space_id, person)
  );
  create table board_messages (
    id text primary key,
    chat_id text not null references board_chats(id) on delete cascade,
    session int not null,
    author text not null,
    text text not null,
    created_at bigint not null
  );
  create index board_messages_chat on board_messages(chat_id, session, created_at);
  `,
  // 2026-12-26: files (spec 021). A material belongs to an idea, an elephant, the space's shelf or a person's board chat;
  // rows with the same content share one stored file. `freed_at`: its content left the disk (a done post's files, or a
  // file with a source freed to make room). Chat messages carry their attachments; a post is done once it is Published.
  `
  alter table materials alter column idea_id drop not null;
  alter table materials add column elephant_id text references elephants(id) on delete cascade;
  alter table materials add column library boolean not null default false;
  alter table materials add column chat_id text references board_chats(id) on delete cascade;
  alter table materials add column source text not null default '';
  alter table materials add column freed_at bigint;
  alter table materials add column used_at bigint;
  create index materials_elephant on materials(elephant_id);
  create index materials_file on materials(file);
  alter table comments add column attachments jsonb not null default '[]';
  alter table board_messages add column attachments jsonb not null default '[]';
  alter table ideas add column keep_files boolean not null default false;
  alter table posts add column done_at bigint;
  update posts set done_at = (extract(epoch from now()) * 1000)::bigint where col = 'published';
  `,
  // 2026-12-26: background tasks (spec 022): work that goes on after the agent's answer, the chat it was started from
  // and the ticket it concerns. A task's card in a chat is a message with `task_id`; its text is only the fallback.
  // The feature is postponed and nothing uses these yet, but boards that ran it have them as this very number.
  `
  create table tasks (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    origin text not null unique,
    kind text not null,
    title text not null,
    state text not null check (state in ('queued', 'running', 'done', 'failed', 'interrupted')),
    stage text not null default '',
    percent real,
    eta_seconds int,
    queue_position int,
    started_at bigint not null,
    updated_at bigint not null,
    ended_at bigint,
    failed_stage text,
    reason text,
    chat_id text references board_chats(id) on delete set null,
    post_id text references posts(id) on delete set null,
    idea_id text references ideas(id) on delete set null,
    material_id text references materials(id) on delete set null,
    subject text not null default ''
  );
  create index tasks_space on tasks(space_id, ended_at);
  create index tasks_post on tasks(post_id);
  create index tasks_idea on tasks(idea_id);
  alter table comments add column task_id text references tasks(id) on delete set null;
  alter table board_messages add column task_id text references tasks(id) on delete set null;
  `,
  // 2026-12-31: voice messages in the chats. The message holds the text; the row holds the sound until it is swept, so
  // `comments.voice` and `board_messages.voice` may name a voice that is gone.
  `
  create table if not exists voices (
    id text primary key,
    space_id text not null references spaces(id) on delete cascade,
    post_id text,
    chat_id text,
    file text not null,
    mime text not null,
    bytes bigint not null,
    duration real not null,
    peaks jsonb not null default '[]',
    state text not null check (state in ('recognising', 'ready', 'failed')),
    code text,
    author text not null,
    created_at bigint not null
  );
  alter table comments add column if not exists voice text;
  alter table board_messages add column if not exists voice text;
  `,
];

/** Runs the migrations up to `upTo` (all by default; tests stop earlier to check an upgrade). */
export async function migrate(db: Db, upTo = MIGRATIONS.length): Promise<void> {
  await db.exec("create table if not exists content_migrations (n int primary key, at bigint not null)");
  const done = new Set((await db.query<{ n: number }>("select n from content_migrations")).map((row) => Number(row.n)));
  for (const [index, sql] of MIGRATIONS.slice(0, upTo).entries()) {
    if (done.has(index + 1)) continue;
    await db.tx(async (tx) => {
      await tx.exec(sql);
      await tx.query("insert into content_migrations (n, at) values ($1, $2)", [index + 1, Date.now()]);
    });
  }
}

/** Tables in dependency order, for export, backup and restore. */
export const TABLES = ["spaces", "members", "space_agents", "space_accounts", "ideas", "directions", "elephants", "board_chats", "materials",
  "posts", "checklist", "post_versions", "post_targets", "approvals", "comments", "notices", "idea_elephants", "variants", "board_messages", "voices"] as const;
