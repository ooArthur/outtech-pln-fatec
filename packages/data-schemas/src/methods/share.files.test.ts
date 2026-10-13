/**
 * AI Hub additions on top of the upstream file snapshot of shared links (#13740), on the
 * real models (tenant isolation plugin included):
 * - `setSharedLinkFiles`: turn files on/off WITHOUT rotating the `shareId` (turning on runs
 *   the content preflight of create/update);
 * - `image_file` content parts (Assistants) are dropped when the link shares no files;
 * - tenant boundary of the read and of the file lookup (regression gate of phase F2).
 * The "links created before the option = no files" promise is covered by the migration
 * spec (`config/__tests__/migrate-share-include-files.spec.js`).
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Constants } from 'librechat-data-provider';
import { createModels } from '~/models';
import { createShareMethods } from './share';
import type { SharedLinkContentSnapshot } from './share';
import { tenantStorage } from '~/config/tenantContext';

const methods = createShareMethods(mongoose);
const asTenant = <T>(ctx: Record<string, unknown>, fn: () => Promise<T>) =>
  tenantStorage.run(ctx as never, fn);

const OWNER = new mongoose.Types.ObjectId().toString();
const A = { tenantId: 'tA', userId: OWNER };
const C1 = '11111111-1111-4111-8111-111111111111';
let server: MongoMemoryServer;

const fileDoc = (file_id: string) => ({
  user: OWNER,
  file_id,
  filename: `${file_id}.png`,
  filepath: `/images/${OWNER}/${file_id}.png`,
  type: 'image/png',
  bytes: 10,
  object: 'file',
  source: 'local',
  usage: 0,
});

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  /* AuditLog (v0.8.7) é append-only: o `deleteMany` dele lança de propósito. */
  await Promise.all(
    Object.values(mongoose.models)
      .filter((model) => model.modelName !== 'AuditLog')
      .map((model) => model.deleteMany({})),
  );
  await asTenant(A, async () => {
    const { Conversation, Message, File } = mongoose.models;
    await Conversation.create({ conversationId: C1, user: OWNER, title: 't', endpoint: 'x' });
    await File.create([fileDoc('upload-1'), fileDoc('chart-1'), fileDoc('after-target')]);
    await Message.create([
      {
        messageId: 'm1',
        conversationId: C1,
        user: OWNER,
        text: 'make a chart',
        isCreatedByUser: true,
        parentMessageId: Constants.NO_PARENT,
        files: [{ file_id: 'upload-1', filepath: `/images/${OWNER}/upload-1.png` }],
      },
      {
        messageId: 'm2',
        conversationId: C1,
        user: OWNER,
        text: 'here',
        isCreatedByUser: false,
        parentMessageId: 'm1',
        attachments: [{ file_id: 'chart-1', filepath: `/images/${OWNER}/chart-1.png` }],
        /* Assistants-style inline image. */
        content: [
          { type: 'text', text: 'here' },
          { type: 'image_file', image_file: { file_id: 'inline-1', filepath: 'https://b/i' } },
        ],
      },
      {
        messageId: 'm3',
        conversationId: C1,
        user: OWNER,
        text: 'later, past the shared message',
        isCreatedByUser: false,
        parentMessageId: 'm2',
        attachments: [{ file_id: 'after-target' }],
      },
    ]);
  });
});

const read = (shareId: string, ctx: Record<string, unknown> = A) =>
  asTenant(ctx, () => methods.getSharedMessages(shareId));
const stored = (shareId: string) =>
  mongoose.models.SharedLink.collection.findOne({ shareId }) as Promise<Record<
    string,
    unknown
  > | null>;
const snapshotIds = async (shareId: string) =>
  (((await stored(shareId))?.fileSnapshots ?? []) as Array<{ file_id: string }>)
    .map((s) => s.file_id)
    .sort();

describe('setSharedLinkFiles (toggle without rotating the link)', () => {
  it('turns files off and on keeping the shareId, expiration and _id', async () => {
    const expiredAt = new Date(Date.now() + 86_400_000);
    const created = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, 'm2', expiredAt, true),
    );
    const { shareId } = created;
    expect(await snapshotIds(shareId)).toEqual(['chart-1', 'upload-1']);

    const off = await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, false));
    expect(off).toEqual({
      shareId,
      conversationId: C1,
      targetMessageId: 'm2',
      snapshotFiles: false,
    });
    let doc = await stored(shareId);
    expect(doc?.snapshotFiles).toBe(false);
    expect(doc).not.toHaveProperty('fileSnapshots');
    expect(String(doc?._id)).toBe(created._id);
    expect((doc?.expiredAt as Date).getTime()).toBe(expiredAt.getTime());

    const viewOff = await read(shareId);
    expect(viewOff?.messages.some((m) => 'attachments' in m || 'files' in m)).toBe(false);

    const on = await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, true));
    expect(on).toMatchObject({ shareId, snapshotFiles: true });
    doc = await stored(shareId);
    expect(doc?.snapshotFiles).toBe(true);
    /* Rebuilt from the frozen branch: nothing past targetMessageId. */
    expect(await snapshotIds(shareId)).toEqual(['chart-1', 'upload-1']);
    const viewOn = await read(shareId);
    const att = viewOn?.messages.flatMap((m) => m.attachments ?? []) ?? [];
    expect(att.map((a) => a.filepath)).toEqual([`/api/share/${shareId}/files/chart-1`]);
  });

  it('turning on does not pick up messages added after the link was created', async () => {
    const { shareId } = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, undefined, undefined, false),
    );
    await asTenant(A, async () => {
      await mongoose.models.File.create(fileDoc('new-file'));
      await mongoose.models.Message.create({
        messageId: 'm4',
        conversationId: C1,
        user: OWNER,
        text: 'new',
        isCreatedByUser: true,
        parentMessageId: 'm3',
        files: [{ file_id: 'new-file' }],
      });
    });

    await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, true));
    expect(await snapshotIds(shareId)).toEqual(['after-target', 'chart-1', 'upload-1']);
  });

  it('only snapshots the owner files (a foreign file_id never widens access)', async () => {
    await asTenant(A, async () => {
      await mongoose.models.File.create({
        ...fileDoc('foreign'),
        user: new mongoose.Types.ObjectId().toString(),
      });
      await mongoose.models.Message.updateOne(
        { messageId: 'm1' },
        { $push: { files: { file_id: 'foreign' } } },
      );
    });
    const { shareId } = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, undefined, undefined, false),
    );
    await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, true));
    expect(await snapshotIds(shareId)).not.toContain('foreign');
  });

  it('refuses a link of another user, an expired link and a missing link', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    await expect(
      asTenant(A, () => methods.setSharedLinkFiles('someone-else', shareId, false)),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });

    await mongoose.models.SharedLink.collection.updateOne(
      { shareId },
      { $set: { expiredAt: new Date(Date.now() - 1000) } },
    );
    await expect(
      asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, true)),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    await expect(
      asTenant(A, () => methods.setSharedLinkFiles(OWNER, 'nope', true)),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    expect((await stored(shareId))?.snapshotFiles).toBe(true);
  });

  it('refuses the same owner id under another tenant', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    await expect(
      asTenant({ tenantId: 'tB', userId: OWNER }, () =>
        methods.setSharedLinkFiles(OWNER, shareId, false),
      ),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    expect((await stored(shareId))?.snapshotFiles).toBe(true);
  });

  it('rejects a non-boolean value', async () => {
    await expect(
      methods.setSharedLinkFiles(OWNER, 'x', 'yes' as unknown as boolean),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  /* The upstream preflight of a link created without files leaves the files out; turning
   * them on later must not skip the content policy. */
  it('turning on runs the content preflight on the frozen branch, with the files', async () => {
    const { shareId } = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, 'm2', undefined, false),
    );
    const seen: SharedLinkContentSnapshot[] = [];
    const preflight = jest.fn(async (snapshot: SharedLinkContentSnapshot) => {
      seen.push(snapshot);
    });

    await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, true, preflight));

    expect(preflight).toHaveBeenCalledTimes(1);
    expect(seen[0].title).toBe('t');
    expect(seen[0].messages.map((m) => m.messageId)).toEqual(['m1', 'm2']);
    expect(seen[0].messages[1].attachments?.[0]).toMatchObject({ file_id: 'chart-1' });
    expect(await snapshotIds(shareId)).toEqual(['chart-1', 'upload-1']);
  });

  it('a preflight rejection keeps the link without files and propagates as is', async () => {
    const { shareId } = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, undefined, undefined, false),
    );
    const blocked = Object.assign(new Error('blocked by policy'), {
      code: 'content_filter_block',
    });

    await expect(
      asTenant(A, () =>
        methods.setSharedLinkFiles(OWNER, shareId, true, async () => {
          throw blocked;
        }),
      ),
    ).rejects.toBe(blocked);
    expect((await stored(shareId))?.snapshotFiles).toBe(false);
    expect(await snapshotIds(shareId)).toEqual([]);
  });

  it('turning off never runs the preflight (retracting is always allowed)', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    const preflight = jest.fn();

    await asTenant(A, () => methods.setSharedLinkFiles(OWNER, shareId, false, preflight));

    expect(preflight).not.toHaveBeenCalled();
    expect((await stored(shareId))?.snapshotFiles).toBe(false);
  });
});

describe('image_file parts when the link shares no files', () => {
  it('off: no files, attachments nor image_file parts leave the server', async () => {
    const { shareId } = await asTenant(A, () =>
      methods.createSharedLink(OWNER, C1, undefined, undefined, false),
    );

    const shared = await read(shareId);
    for (const message of shared?.messages ?? []) {
      expect(message).not.toHaveProperty('attachments');
      expect(message).not.toHaveProperty('files');
      for (const part of (message.content ?? []) as Array<{ type?: string }>) {
        expect(part.type).not.toBe('image_file');
      }
    }
    const m2 = shared?.messages.find((m) => (m.content as unknown[] | undefined)?.length);
    expect(m2?.content).toEqual([{ type: 'text', text: 'here' }]);
  });

  it('admin switch off (options.snapshotFiles=false) also drops them', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    const shared = await asTenant(A, () =>
      methods.getSharedMessages(shareId, undefined, { snapshotFiles: false }),
    );
    const parts = (shared?.messages ?? []).flatMap(
      (m) => (m.content ?? []) as Array<{ type?: string }>,
    );
    expect(parts.some((p) => p.type === 'image_file')).toBe(false);
  });

  it('on: content is kept as is', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    const shared = await read(shareId);
    const parts = (shared?.messages ?? []).flatMap(
      (m) => (m.content ?? []) as Array<{ type?: string }>,
    );
    expect(parts.some((p) => p.type === 'image_file')).toBe(true);
  });
});

describe('tenant boundary of the shared link', () => {
  it('a viewer of another tenant can neither read the share nor resolve its files', async () => {
    const { shareId } = await asTenant(A, () => methods.createSharedLink(OWNER, C1));
    const otherTenant = { tenantId: 'tB', userId: 'intruder' };

    await expect(read(shareId, otherTenant)).resolves.toBeNull();
    await expect(
      asTenant(otherTenant, () => methods.getSharedLinkFile(shareId, 'chart-1')),
    ).resolves.toMatchObject({ file: null });
    await expect(
      asTenant(A, () => methods.getSharedLinkFile(shareId, 'chart-1')),
    ).resolves.toMatchObject({ file: { file_id: 'chart-1' } });
  });
});
