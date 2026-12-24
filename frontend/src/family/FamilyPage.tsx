// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 11.1 (D54/D56) — the family page and the invite banner.
 *
 * - Everyone sees the families they are in and who else is in them.
 * - A Parent/Guardian (or the site admin) invites people who have signed in, sets each member's
 *   nickname and kind, sets each kid's public-sharing option, and removes members.
 * - An invite does nothing until the invited person taps Join (consent).
 * - Anyone can leave a family. A family always keeps one Parent/Guardian (the API enforces it).
 *
 * The buttons are UX only: the API checks every permission itself. PII (D32): errors are logged
 * without names. The public-sharing setting is recorded now; it takes effect with public playlists.
 */

import { useCallback, useEffect, useState } from 'react';
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import type { FamiliesResponse, FamilyMember, FamilyView, MemberKind, Person, PublicSharing } from '@slaylist/shared';
import { useApiFetch } from '../api/client.js';

export const KIND_LABEL: Record<MemberKind, string> = { guardian: 'Parent/Guardian', kid: 'Kid' };

export const SHARING_LABEL: Record<PublicSharing, string> = {
  'not-allowed': 'Not allowed',
  'with-approval': 'Allowed with Parent/Guardian approval',
  allowed: 'Allowed',
};

/** The owner's wording for the strictest-setting rule. */
export const STRICTEST_NOTE =
  'Adults and kids can belong to more than one family. Parent/Guardians set whether a kid may share songs on public playlists. ' +
  'If a kid is allowed in one family and not in another, we can’t allow it both ways, so for safety the strictest setting applies. ' +
  'If that isn’t acceptable, the kid would need to leave the family with the stricter setting.';

export function nameOf(m: Pick<FamilyMember, 'nickname' | 'displayName'>): string {
  return m.nickname || m.displayName || 'Unnamed account';
}

type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: FamiliesResponse };

/** Loads `GET /api/families`; `reload()` re-fetches after a change. */
export function useFamilies(): { load: Load; reload: () => void } {
  const apiFetch = useApiFetch();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [n, setN] = useState(0);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/families');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as FamiliesResponse;
        if (!cancelled) setLoad({ status: 'ready', data });
      } catch (err) {
        if (err instanceof InteractionRequiredAuthError) return;
        console.error('Family load failed', err); // D32: no names
        if (!cancelled) setLoad((prev) => (prev.status === 'ready' ? prev : { status: 'error' }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { load, reload };
}

/** Sends one change and reports a friendly error. Returns true on success. */
function useSend(onDone: () => void) {
  const apiFetch = useApiFetch();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = useCallback(
    async (path: string, method: string, body: unknown, failMessage: string): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        const res = await apiFetch(path, {
          method,
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!res.ok) {
          const detail = ((await res.json().catch(() => ({}))) as { error?: string }).error;
          // The API's 409 messages are written for people ("a family needs at least one Parent/Guardian").
          throw Object.assign(new Error(`HTTP ${res.status}`), { detail: res.status === 409 ? detail : undefined });
        }
        onDone();
        return true;
      } catch (err) {
        if (err instanceof InteractionRequiredAuthError) return false;
        console.error('Family change failed', err); // D32: no names
        const detail = (err as { detail?: string }).detail;
        setError(detail ? `${failMessage} (${detail})` : failMessage);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [apiFetch, onDone],
  );
  return { send, busy, error };
}

/** Shown above every view while the caller has an invite to answer. */
export function InviteBanner({ load, reload, onJoined }: { load: Load; reload: () => void; onJoined?: () => void }) {
  const done = useCallback(() => {
    reload();
    onJoined?.();
  }, [reload, onJoined]);
  const { send, busy, error } = useSend(done);
  if (load.status !== 'ready') return null;
  const invites = load.data.families.filter((f) => f.me?.status === 'invited');
  if (invites.length === 0) return null;
  return (
    <section className="invite-banner" aria-label="Family invites">
      {invites.map((f) => {
        const base = `/api/families/${encodeURIComponent(f.id)}`;
        return (
          <div key={f.id} className="invite">
            <p>
              {f.me?.invitedByName || 'Someone'} invited you to join <strong>{f.name}</strong> as a{' '}
              {f.me?.kind === 'guardian' ? 'Parent/Guardian' : 'Kid'}.
            </p>
            <div className="invite-actions">
              <button type="button" disabled={busy} onClick={() => void send(`${base}/accept`, 'POST', undefined, 'Couldn’t join just now. Try again.')}>
                Join
              </button>
              <button type="button" className="button-quiet" disabled={busy} onClick={() => void send(`${base}/decline`, 'POST', undefined, 'Couldn’t answer just now. Try again.')}>
                No thanks
              </button>
            </div>
          </div>
        );
      })}
      {error && <p className="family-error" role="alert">{error}</p>}
    </section>
  );
}

export function FamilyPage({
  load,
  reload,
  role,
  ownerOid,
  onChanged,
}: {
  load: Load;
  reload: () => void;
  role: string;
  ownerOid?: string;
  onChanged?: () => void;
}) {
  const done = useCallback(() => {
    reload();
    onChanged?.();
  }, [reload, onChanged]);

  if (load.status === 'loading') return <p>Loading your family…</p>;
  if (load.status === 'error') return <p>Couldn’t load your family just now. Try refreshing the page.</p>;

  const { families, myPublicSharing } = load.data;
  const shown = families.filter((f) => f.canManage || f.me?.status === 'active');
  return (
    <section className="family">
      {shown.length === 0 && role !== 'admin' && (
        <p>You’re not in a family yet. A Parent/Guardian can invite you, and the invite will show up here.</p>
      )}
      {myPublicSharing && (
        <p className="family-note">
          Sharing your songs on public playlists: <strong>{SHARING_LABEL[myPublicSharing]}</strong>.
        </p>
      )}
      {shown.map((f) => (
        <FamilyCard key={f.id} family={f} ownerOid={ownerOid} onDone={done} />
      ))}
      {role === 'admin' && <CreateFamily first={shown.length === 0} onDone={done} />}
    </section>
  );
}

function FamilyCard({ family, ownerOid, onDone }: { family: FamilyView; ownerOid?: string; onDone: () => void }) {
  const { send, busy, error } = useSend(onDone);
  const base = `/api/families/${encodeURIComponent(family.id)}`;
  const amActive = family.me?.status === 'active';
  const hasKids = family.members.some((m) => m.kind === 'kid');

  async function remove(m: FamilyMember) {
    const self = m.oid === ownerOid;
    const question = self
      ? `Leave ${family.name}?`
      : m.status === 'invited'
        ? `Cancel the invite for ${nameOf(m)}?`
        : `Remove ${nameOf(m)} from ${family.name}?`;
    if (!window.confirm(question)) return;
    await send(`${base}/members/${encodeURIComponent(m.oid)}`, 'DELETE', undefined, self ? 'Couldn’t leave just now.' : 'Couldn’t remove them just now.');
  }

  return (
    <article className="family-card">
      <h2>{family.name}</h2>
      <ul className="member-list">
        {family.members.map((m) => (
          <MemberRow
            key={m.oid}
            member={m}
            isMe={m.oid === ownerOid}
            canManage={family.canManage}
            busy={busy}
            onSave={(patch) => send(`${base}/members/${encodeURIComponent(m.oid)}`, 'PATCH', patch, 'Couldn’t save that change.')}
            onRemove={() => void remove(m)}
          />
        ))}
      </ul>
      {error && <p className="family-error" role="alert">{error}</p>}
      {family.canManage && hasKids && <p className="family-fine">{STRICTEST_NOTE} The setting takes effect when public playlists arrive.</p>}
      {family.canManage && <InviteForm family={family} onDone={onDone} />}
      {amActive && !family.canManage && ownerOid && (
        <button
          type="button"
          className="button-small"
          disabled={busy}
          onClick={() => {
            const me = family.members.find((m) => m.oid === ownerOid);
            if (me) void remove(me);
          }}
        >
          Leave this family
        </button>
      )}
    </article>
  );
}

function MemberRow({
  member,
  isMe,
  canManage,
  busy,
  onSave,
  onRemove,
}: {
  member: FamilyMember;
  isMe: boolean;
  canManage: boolean;
  busy: boolean;
  onSave: (patch: { nickname: string; kind: MemberKind; publicSharing?: PublicSharing }) => Promise<boolean>;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [nickname, setNickname] = useState(member.nickname ?? '');
  const [kind, setKind] = useState<MemberKind>(member.kind);
  const [sharing, setSharing] = useState<PublicSharing>(member.publicSharing ?? 'not-allowed');
  const name = nameOf(member);

  if (editing) {
    return (
      <li className="member is-editing">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onSave(kind === 'kid' ? { nickname, kind, publicSharing: sharing } : { nickname, kind }).then((ok) => ok && setEditing(false));
          }}
        >
          <label>
            Name shown in SLAYList
            <input type="text" value={nickname} maxLength={40} placeholder={member.displayName} onChange={(e) => setNickname(e.target.value)} />
          </label>
          <label>
            Role in the family
            <select value={kind} onChange={(e) => setKind(e.target.value as MemberKind)}>
              <option value="guardian">{KIND_LABEL.guardian}</option>
              <option value="kid">{KIND_LABEL.kid}</option>
            </select>
          </label>
          {kind === 'kid' && (
            <label>
              Share songs on public playlists
              <select value={sharing} onChange={(e) => setSharing(e.target.value as PublicSharing)}>
                {(Object.keys(SHARING_LABEL) as PublicSharing[]).map((s) => (
                  <option key={s} value={s}>
                    {SHARING_LABEL[s]}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="member-actions">
            <button type="submit" disabled={busy}>
              Save
            </button>
            <button type="button" className="button-quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="member">
      <div className="member-main">
        <span className="member-name">
          {name}
          {isMe && <span className="member-you"> (you)</span>}
        </span>
        <span className="member-meta">
          {KIND_LABEL[member.kind]}
          {member.status === 'invited' && <span className="chip">Invited</span>}
          {member.kind === 'kid' && canManage && <span className="member-sharing">Public playlists: {SHARING_LABEL[member.publicSharing ?? 'not-allowed']}</span>}
        </span>
      </div>
      {canManage && (
        <span className="member-actions">
          {member.status === 'active' && (
            <button type="button" className="button-small" disabled={busy} onClick={() => setEditing(true)} aria-label={`Edit ${name}`}>
              Edit
            </button>
          )}
          <button type="button" className="button-small button-danger" disabled={busy} onClick={onRemove} aria-label={isMe ? 'Leave this family' : `Remove ${name}`}>
            {isMe ? 'Leave' : member.status === 'invited' ? 'Cancel invite' : 'Remove'}
          </button>
        </span>
      )}
    </li>
  );
}

function InviteForm({ family, onDone }: { family: FamilyView; onDone: () => void }) {
  const apiFetch = useApiFetch();
  const { send, busy, error } = useSend(onDone);
  const [people, setPeople] = useState<Person[] | null>(null);
  const [oid, setOid] = useState('');
  const [kind, setKind] = useState<MemberKind>('kid');
  const [nickname, setNickname] = useState('');
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/people');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { people: Person[] };
        if (!cancelled) setPeople(body.people);
      } catch (err) {
        if (err instanceof InteractionRequiredAuthError) return;
        console.error('People load failed', err); // D32: no names
        if (!cancelled) setPeople([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch]);

  const inFamily = new Set(family.members.map((m) => m.oid));
  const candidates = (people ?? []).filter((p) => !inFamily.has(p.oid));

  return (
    <form
      className="invite-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!oid) return;
        void send(`/api/families/${encodeURIComponent(family.id)}/members`, 'POST', { oid, kind, nickname }, 'Couldn’t send that invite.').then((ok) => {
          if (ok) {
            setOid('');
            setNickname('');
            setSent(true);
          }
        });
      }}
    >
      <h3>Invite someone</h3>
      {people !== null && candidates.length === 0 ? (
        <p className="family-fine">Everyone who has signed in is already here. Ask the person to open SLAYList once, then invite them.</p>
      ) : (
        <>
          <label>
            Person
            <select value={oid} onChange={(e) => { setOid(e.target.value); setSent(false); }} disabled={people === null}>
              <option value="">{people === null ? 'Loading…' : 'Choose someone who has signed in'}</option>
              {candidates.map((p) => (
                <option key={p.oid} value={p.oid}>
                  {p.displayName || 'Unnamed account'}
                </option>
              ))}
            </select>
          </label>
          <label>
            As a
            <select value={kind} onChange={(e) => setKind(e.target.value as MemberKind)}>
              <option value="kid">{KIND_LABEL.kid}</option>
              <option value="guardian">{KIND_LABEL.guardian}</option>
            </select>
          </label>
          <label>
            Name shown in SLAYList (optional)
            <input type="text" value={nickname} maxLength={40} onChange={(e) => setNickname(e.target.value)} />
          </label>
          <button type="submit" disabled={busy || !oid}>
            Send invite
          </button>
          <p className="family-fine">They join only after they accept the invite in SLAYList.</p>
        </>
      )}
      {sent && <p className="family-ok">Invite sent. They’ll see it next time they open SLAYList.</p>}
      {error && <p className="family-error" role="alert">{error}</p>}
    </form>
  );
}

function CreateFamily({ first, onDone }: { first: boolean; onDone: () => void }) {
  const { send, busy, error } = useSend(onDone);
  const [name, setName] = useState('');
  return (
    <form
      className="create-family"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        void send('/api/families', 'POST', { name }, 'Couldn’t create the family.').then((ok) => ok && setName(''));
      }}
    >
      <h3>{first ? 'Create your family' : 'Create another family'}</h3>
      <label>
        Family name
        <input type="text" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </label>
      <button type="submit" disabled={busy || !name.trim()}>
        Create family
      </button>
      <p className="family-fine">You’ll be its first Parent/Guardian.</p>
      {error && <p className="family-error" role="alert">{error}</p>}
    </form>
  );
}
