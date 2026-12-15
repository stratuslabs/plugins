import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * How far each agent has read its Photon project's events, kept across
 * restarts so that texts sent while the daemon was down are caught up and
 * none is answered twice.
 *
 * Photon numbers every event in a project (`seq`, increasing). Per
 * project id the record keeps:
 *
 * - `cursor`: every event at or before it that this channel took has been
 *   settled (answered, refused, or not for the agent). Catch-up resumes
 *   after it.
 * - `settled`: events after the cursor that are already settled, because
 *   an earlier one is still open. A catch-up skips them.
 *
 * The record also keeps `chats`: for each person, the project, space and
 * agent user (`sender`) they last texted, so the agent can still text them
 * first after a restart.
 *
 * One file per agent, `<agentId>.v2.json`, written whole to a temporary file
 * that is synced and renamed over the old one, so a crash leaves either
 * the old record or the new one. Owner-only. Versions before Photon 2.0
 * kept `<agentId>.json`, which this one leaves alone.
 */

const VERSION = 2;

const validLine = (line) => line !== null && typeof line === 'object'
  && Number.isSafeInteger(line.cursor) && line.cursor >= 0
  && Array.isArray(line.settled) && line.settled.every((sequence) => Number.isSafeInteger(sequence) && sequence > line.cursor);

export const createCursorStore = ({ directory }) => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fileFor = (agentId) => path.join(directory, `${agentId}.v2.json`);
  return {
    file: fileFor,
    /**
     * The agent's record, or undefined when it has none yet. A file that
     * can't be read or doesn't hold a record throws: reading on from a
     * guess could answer old texts again or skip new ones.
     */
    load(agentId) {
      let text;
      try {
        text = readFileSync(fileFor(agentId), 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          return undefined;
        }
        throw new Error(`could not read ${fileFor(agentId)}: ${error.message}`);
      }
      let record;
      try {
        record = JSON.parse(text);
      } catch {
        throw new Error(`${fileFor(agentId)} is not valid JSON`);
      }
      if (record?.version !== VERSION || record.lines === null || typeof record.lines !== 'object'
        || !Object.values(record.lines).every(validLine)) {
        throw new Error(`${fileFor(agentId)} does not hold a read position this version understands`);
      }
      // Where to text each person. Optional, and a bad entry is only
      // dropped: the worst a lost route costs is waiting for their next text.
      const chats = {};
      if (record.chats !== null && typeof record.chats === 'object') {
        for (const [handle, route] of Object.entries(record.chats)) {
          if (typeof route?.line === 'string' && typeof route?.chatGuid === 'string' && typeof route?.sender === 'string') {
            chats[handle] = { line: route.line, chatGuid: route.chatGuid, sender: route.sender };
          }
        }
      }
      return { lines: record.lines, chats };
    },
    save(agentId, record) {
      const file = fileFor(agentId);
      const temporary = `${file}.${process.pid}.tmp`;
      const fd = openSync(temporary, 'w', 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ version: VERSION, lines: record.lines, ...(record.chats && Object.keys(record.chats).length > 0 ? { chats: record.chats } : {}) })}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, file);
    },
  };
};
