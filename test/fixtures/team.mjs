import { principalWriteGuards } from '../../dist/principal-history.js';
import { fileURLToPath } from 'node:url';
export const fixtureConfig=fileURLToPath(new URL('./team.json',import.meta.url));

// Migration fixtures create a current database, then reconstruct its older schema.
// Undoes migrations 11 to 18, for tests that build an older database from a current one.
/** Takes migration 29 (T2608: no checkpoint or wip search copies) and 28 (T2579: the two event indices) away. */
/** Takes migration 30 away (T2634): the two task columns. */
/** Takes migration 31 away (T2580): the archive tables, their view and triggers, and restores the plain history delete trigger. */
/** Takes migration 32 away (T2834): the needs and heavy task columns. */
/** Takes migration 34 away (T3033): category, size, the closings and the token spans. */
/** Takes migration 35 away (T3105): the closing columns of the two-session close. */
/** Takes migration 36 away (T3154): the hand-over mark on mail. */
/** Takes migrations 39 and 38 away: the mark of 39 (its table is made again from itself, T3068), the merges and the cause of a bug (T3448). */
/** Takes migration 47 away (T4155): the kind a task is for. */
/** Takes migration 49 away (T4251): the archive of mail to a kind, the members' kinds and the run's counts as migration 31 made them. */
const stripWriterGuards = [...principalWriteGuards.matchAll(/CREATE TRIGGER (principal_writer_\w+)/g)]
  .map(([,name]) => 'DROP TRIGGER '+name+'; ').join('');
/** Takes migration 60 away (T6781): the MUST's effort, the SHOULD's model and the waiting reassignment. */
export const stripMarksSql = `
DROP INDEX tasks_reassign;
ALTER TABLE tasks DROP COLUMN reassign_event;
ALTER TABLE tasks DROP COLUMN should_model;
ALTER TABLE tasks DROP COLUMN must_effort;
DELETE FROM schema_migrations WHERE version=60;
`;
export const stripJobScopeSql = stripMarksSql + `
ALTER TABLE jobs DROP COLUMN scoped_worker_id;
ALTER TABLE jobs DROP COLUMN scoped_generation;
ALTER TABLE jobs DROP COLUMN scoped_checkout_id;
DELETE FROM schema_migrations WHERE version=59;
`;
export const stripCheckoutRebindSql = stripJobScopeSql + `
DROP TABLE task_runtime_attempts;
ALTER TABLE tasks DROP COLUMN expected_machine_demand;
ALTER TABLE tasks DROP COLUMN expected_active_minutes;
DELETE FROM schema_migrations WHERE version=58;
ALTER TABLE tasks DROP COLUMN not_before;
DELETE FROM schema_migrations WHERE version=57;
DROP INDEX registry_active_root;
DROP INDEX registry_active_git_dir;
ALTER TABLE registry_checkouts DROP COLUMN superseded_at;
CREATE UNIQUE INDEX v55_root ON registry_checkouts(root);
CREATE UNIQUE INDEX v55_git_dir ON registry_checkouts(git_dir);
DELETE FROM schema_migrations WHERE version=56;
`;
export const stripJobBookingsSql = stripCheckoutRebindSql + `
DROP TABLE job_bookings;
DELETE FROM schema_migrations WHERE version=55;
`;
export const stripStandingGrantsSql = stripJobBookingsSql + `
DROP TABLE standing_install_uses;
DROP TABLE standing_install_reviews;
DROP TABLE standing_grant_uses;
DROP TABLE standing_grants;
DELETE FROM schema_migrations WHERE version=54;
`;
export const stripDeferredReviewSql = stripStandingGrantsSql + `
DROP TABLE deferred_review_audit;
DROP TABLE deferred_reviews;
DROP TABLE deferred_review_shortages;
DROP TABLE deferred_review_modes;
DELETE FROM schema_migrations WHERE version IN (52,53);
`;
export const stripTierNeedsSql = stripDeferredReviewSql + `
ALTER TABLE tasks RENAME COLUMN needs TO needs_after_tiers;
ALTER TABLE tasks RENAME COLUMN scope TO scope_after_tiers;
ALTER TABLE tasks ADD COLUMN needs TEXT CHECK(needs IN ('sonnet','opus','core','review'));
ALTER TABLE tasks ADD COLUMN scope TEXT CHECK(scope IN ('single-file'));
UPDATE tasks SET needs=needs_after_tiers, scope=scope_after_tiers WHERE needs_after_tiers IS NOT NULL OR scope_after_tiers IS NOT NULL;
ALTER TABLE tasks DROP COLUMN needs_after_tiers;
ALTER TABLE tasks DROP COLUMN scope_after_tiers;
DELETE FROM schema_migrations WHERE version=51;
`;
export const stripPrincipalsSql=stripWriterGuards+stripTierNeedsSql+"DROP TRIGGER allocated_role_retained; DROP TRIGGER principal_legacy_history; DROP TRIGGER principal_sequence; DROP TABLE restored_generations; DROP TABLE principal_releases; DROP TABLE principal_generations; DROP TRIGGER allocated_role_fixed; DROP TRIGGER role_register; DROP TRIGGER role_key_reserved; DROP TRIGGER role_key_fixed; DROP TABLE role_principals; DELETE FROM schema_migrations WHERE version=50; ";
export const stripKindArchiveSql=stripPrincipalsSql+"DROP TRIGGER kind_claims_delete_needs_copy; DROP TRIGGER kind_mail_delete_needs_copy; DROP TABLE archive_kind_claims; DROP TABLE archive_kind_mail; DROP TRIGGER archive_members_update; DROP TRIGGER archive_members_delete; CREATE TABLE archive_members_old(run_id INTEGER NOT NULL REFERENCES archive_runs(id), kind TEXT NOT NULL CHECK(kind IN ('event','message','receipt')), key TEXT NOT NULL, PRIMARY KEY(run_id,kind,key)) WITHOUT ROWID; INSERT INTO archive_members_old SELECT run_id,kind,key FROM archive_members; DROP TABLE archive_members; ALTER TABLE archive_members_old RENAME TO archive_members; CREATE TRIGGER archive_members_update BEFORE UPDATE ON archive_members BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END; CREATE TRIGGER archive_members_delete BEFORE DELETE ON archive_members BEGIN SELECT RAISE(ABORT,'The archive is append-only'); END; ALTER TABLE archive_runs DROP COLUMN kind_claims; ALTER TABLE archive_runs DROP COLUMN kind_mail; DELETE FROM schema_migrations WHERE version=49; ";
/** Takes migrations 49 and 48 away (T4245): mail to a kind, and the receipts delete guard as migration 31 made it. */
export const stripKindMailSql=stripKindArchiveSql+"DROP TABLE kind_claims; DROP TABLE kind_mail; DROP TRIGGER receipts_delete_needs_copy; CREATE TRIGGER receipts_delete_needs_copy BEFORE DELETE ON receipts WHEN NOT EXISTS (SELECT 1 FROM archive_receipts a WHERE a.workspace_id=OLD.workspace_id AND a.message_id=OLD.message_id AND a.recipient=OLD.recipient AND a.state IS OLD.state AND a.read_at IS OLD.read_at AND a.done_at IS OLD.done_at) BEGIN SELECT RAISE(ABORT,'Mail is moved only by archive'); END; DELETE FROM schema_migrations WHERE version=48; ";
export const stripKindSql=stripKindMailSql+"DROP TRIGGER tasks_kind_or_role_insert; DROP TRIGGER tasks_kind_or_role_update; ALTER TABLE tasks DROP COLUMN for_kind; DELETE FROM schema_migrations WHERE version=47; ";
/** Takes migrations 47 and 46 away (T4154): the placement signals on tasks. */
export const stripPlacementSql=stripKindSql+"ALTER TABLE tasks DROP COLUMN ui; ALTER TABLE tasks DROP COLUMN scope; ALTER TABLE tasks DROP COLUMN critical; DELETE FROM schema_migrations WHERE version=46; ";
export const stripRunnerNsSql=stripPlacementSql+"ALTER TABLE jobs DROP COLUMN runner_ns; DELETE FROM schema_migrations WHERE version=45; ";
export const stripRemindersSql=stripRunnerNsSql+"DROP TRIGGER immutable_said_source; ALTER TABLE said DROP COLUMN nonhuman_input; DELETE FROM schema_migrations WHERE version=44; DROP TABLE reminders; DELETE FROM schema_migrations WHERE version=43; ";
export const stripRoleNotesSql=stripRemindersSql+"DROP TABLE role_notes; DELETE FROM schema_migrations WHERE version=42; ";
/** Takes migration 40 away (T3649): the replies to what was said. */
export const stripQuestionNextSql=stripRoleNotesSql+"DROP TABLE question_next_steps; DELETE FROM schema_migrations WHERE version=41; ";
export const stripRepliesSql=stripQuestionNextSql+"DROP TABLE said_unanswered; DROP TABLE said_reply_links; DROP TABLE said_replies; DROP TRIGGER immutable_said_turn; DROP INDEX said_turn; ALTER TABLE said DROP COLUMN session; ALTER TABLE said DROP COLUMN prompt; DELETE FROM schema_migrations WHERE version=40; ";
export const stripMergesSql=stripRepliesSql+"DROP TABLE merge_readers; DROP TABLE merge_authors; DROP TABLE merge_tasks; DROP TABLE merges; ALTER TABLE tasks DROP COLUMN caused_by; DELETE FROM schema_migrations WHERE version IN (38,39); ";
export const stripRelayApprovalSql=stripMergesSql+`DROP TABLE relay_actions;
DROP TRIGGER immutable_said_update;
ALTER TABLE said DROP COLUMN from_hook;
CREATE TRIGGER immutable_said_update BEFORE UPDATE ON said WHEN NOT (
  OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND NEW.removed_by IS NOT NULL
  AND NEW.text IS ('Removed by ' || NEW.removed_by || ' at ' || NEW.removed_at)
  AND NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.key IS OLD.key AND NEW.human IS OLD.human
  AND NEW.relayed_by IS OLD.relayed_by AND NEW.task_id IS OLD.task_id AND NEW.said_at IS OLD.said_at AND NEW.recorded_at IS OLD.recorded_at
) BEGIN SELECT RAISE(ABORT,'The record is append-only'); END;
DELETE FROM schema_migrations WHERE version=37; `;
export const stripHandoverSql=stripRelayApprovalSql+"ALTER TABLE archive_messages DROP COLUMN handover; ALTER TABLE messages DROP COLUMN handover; DELETE FROM schema_migrations WHERE version=36; ";
export const stripClosingSql=stripHandoverSql+"DROP INDEX tasks_closing; ALTER TABLE tasks DROP COLUMN closing_since; ALTER TABLE tasks DROP COLUMN closed_by; ALTER TABLE tasks DROP COLUMN confirmed_at; DELETE FROM schema_migrations WHERE version=35; ";
export const stripStatsSql=stripClosingSql+"DROP TABLE token_spans; DROP INDEX task_closings_time; DROP TABLE task_closings; ALTER TABLE tasks DROP COLUMN category; ALTER TABLE tasks DROP COLUMN size; DELETE FROM schema_migrations WHERE version=34; ";
export const stripPickSql=stripStatsSql+"ALTER TABLE tasks DROP COLUMN effort; DELETE FROM schema_migrations WHERE version=33; ALTER TABLE tasks DROP COLUMN needs; ALTER TABLE tasks DROP COLUMN heavy; DELETE FROM schema_migrations WHERE version=32; ";
export const stripArchiveSql=stripPickSql+"DROP VIEW events_all; DROP TABLE archive_members; DROP TABLE archive_runs; DROP TABLE archive_receipts; DROP TABLE archive_messages; DROP TABLE archive_events; DROP TRIGGER immutable_events_delete; DROP TRIGGER messages_delete_needs_copy; DROP TRIGGER receipts_delete_needs_copy; CREATE TRIGGER immutable_events_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END; DELETE FROM schema_migrations WHERE version=31; ";
export const stripAreaSql=stripArchiveSql+"ALTER TABLE tasks DROP COLUMN area; ALTER TABLE tasks DROP COLUMN work_type; DELETE FROM schema_migrations WHERE version=30; ";
export const stripIndexSql=stripAreaSql+"DELETE FROM schema_migrations WHERE version=29; DROP INDEX events_entity_id; DROP INDEX events_by_entity; DELETE FROM schema_migrations WHERE version=28;";
/** Takes migration 27 away (T2496, T2497): the two added columns. */
export const stripViewerSql=stripIndexSql+"ALTER TABLE roles DROP COLUMN viewer; ALTER TABLE tasks DROP COLUMN johan_feedback; DELETE FROM schema_migrations WHERE version=27; ";
/** Takes migration 26 away: the history's trigger names tables the older strips drop, so it goes first. */
export const stripRemovalsSql=stripViewerSql+"DROP TRIGGER immutable_events_update; CREATE TRIGGER immutable_events_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'History is append-only'); END; DROP TABLE removals; DELETE FROM schema_migrations WHERE version=26; ";
export const stripNewerSql=stripRemovalsSql+'DROP TABLE said_links; DROP TABLE words_marks; ALTER TABLE facts DROP COLUMN words; DROP TABLE said; ALTER TABLE facts DROP COLUMN guards; ALTER TABLE questions DROP COLUMN seen; DROP INDEX refusals_time; DROP TABLE refusals; DROP TABLE schedule_ticks; DROP TABLE occurrences; DROP INDEX schedules_due; DROP TABLE schedules; DROP INDEX topic_links_topic; DROP TABLE topic_links; ALTER TABLE tasks DROP COLUMN kind; ALTER TABLE facts DROP COLUMN expires_at; DROP TABLE rule_loads; DROP TABLE rule_versions; DROP TABLE rule_proposals; DROP INDEX feedback_open; DROP TABLE feedback; ALTER TABLE tasks DROP COLUMN spare; DROP TABLE scored_wake_delivery; ALTER TABLE messages DROP COLUMN urgency; ALTER TABLE messages DROP COLUMN urgency_reason; ALTER TABLE messages DROP COLUMN immediate;';
