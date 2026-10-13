"""Migra conversas do Open WebUI (webui.db SQLite) para o LibreChat/AiHub (MongoDB).

Uso:
  python3 migrate_openwebui.py --dry-run            # relatório, sem escrever
  python3 migrate_openwebui.py --pilot <chat_id>    # migra 1 chat
  python3 migrate_openwebui.py --run                # migra tudo (usuários casados por e-mail)

Idempotente: conversationId = id original do chat; já existente é pulado.
Rollback: db.conversations/messages.deleteMany({importedFrom: 'open-webui'}).
"""

import argparse
import json
import re
import sqlite3
import sys
import uuid
from datetime import datetime, timezone

from bson import ObjectId
from pymongo import MongoClient

SCRATCH = '/private/tmp/claude-501/-Users-arthurrosa-Documents-GitHub-aihub/0d0cd641-fb70-4daa-af89-5643d7b2576c/scratchpad'
MONGO = 'mongodb://127.0.0.1:27099/AIHub'
ENDPOINT = 'AiHub Bedrock'
ROOT = '00000000-0000-0000-0000-000000000000'
MARKER = 'open-webui'

MODEL_RULES = [
    (r'sonnet-5', 'claude-sonnet-5'),
    (r'sonnet', 'claude-sonnet-4-6'),
    (r'opus-4-8', 'claude-opus-4-8'),
    (r'opus', 'claude-opus-4-8'),
    (r'haiku', 'claude-haiku-4-5'),
    (r'fable', 'claude-fable-5'),
    (r'gpt-5\.5', 'gpt-5.5'),
    (r'gpt-5\.4-mini', 'gpt-5.4-mini'),
    (r'gpt', 'gpt-5.4'),
    (r'nano-banana-pro|gemini.*pro.*image|gemini-3-pro-image', 'nano-banana-pro'),
    (r'image', 'nano-banana-flash'),
    (r'gemini.*lite', 'gemini-3.1-flash-lite'),
    (r'gemini.*pro', 'gemini-3.1-pro'),
    (r'gemini', 'gemini-3.5-flash'),
    (r'deepseek', 'deepseek-v4-flash'),
    (r'kimi', 'kimi-k2.6'),
    (r'llama', 'llama-4-maverick'),
    (r'mistral', 'mistral-large-3'),
    (r'glm', 'glm-5'),
    (r'nova', 'nova-2-lite'),
]
DEFAULT_MODEL = 'claude-sonnet-4-6'


def map_model(raw):
    raw = (raw or '').strip()
    low = raw.lower()
    for pat, target in MODEL_RULES:
        if re.search(pat, low):
            return target
    return DEFAULT_MODEL


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for p in content:
            if isinstance(p, str):
                parts.append(p)
            elif isinstance(p, dict) and p.get('type') == 'text':
                parts.append(p.get('text', ''))
        return '\n'.join(parts)
    return '' if content is None else str(content)


def dt(epoch):
    try:
        e = float(epoch)
        if e > 1e12:  # ms
            e /= 1000.0
        return datetime.fromtimestamp(e, tz=timezone.utc)
    except (TypeError, ValueError):
        return datetime.now(tz=timezone.utc)


def load_chats(sq, only_chat_id=None):
    q = 'SELECT c.id, c.user_id, c.title, c.chat, c.created_at, c.updated_at, c.archived, u.email FROM chat c JOIN user u ON u.id = c.user_id'
    args = ()
    if only_chat_id:
        q += ' WHERE c.id = ?'
        args = (only_chat_id,)
    return sq.execute(q, args).fetchall()


def convert(chat_row, mongo_user_id):
    chat_id, _uid, title, blob, created, updated, archived, _email = chat_row
    data = json.loads(blob)
    history = (data.get('history') or {}).get('messages') or {}
    if not history:
        return None, 'sem history'

    msgs = sorted(history.values(), key=lambda m: (m.get('timestamp') or 0))
    known_ids = {m.get('id') for m in msgs}

    def scoped_id(orig_id):
        # Chats clonados no Open WebUI compartilham IDs de mensagem; o Mongo tem
        # índice único (messageId, user). uuid5 mantém determinismo/idempotência.
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f'open-webui:{chat_id}:{orig_id}'))

    conv_model = DEFAULT_MODEL
    docs = []
    for m in msgs:
        raw_model = (m.get('model') or (m.get('models') or [''])[0] or '').strip()
        is_user = m.get('role') == 'user'
        model = None if is_user else map_model(raw_model)
        if model:
            conv_model = model
        parent = m.get('parentId')
        parent_id = scoped_id(parent) if parent in known_ids else ROOT
        when = dt(m.get('timestamp') or created)
        docs.append({
            '_id': ObjectId(),
            'messageId': scoped_id(m.get('id')),
            'conversationId': chat_id,
            'user': mongo_user_id,
            'parentMessageId': parent_id,
            'isCreatedByUser': is_user,
            'sender': 'User' if is_user else (raw_model or 'Assistant'),
            'model': model,
            'endpoint': ENDPOINT,
            'text': text_of(m.get('content')),
            'unfinished': False,
            'error': False,
            'tokenCount': 0,
            '_meiliIndex': False,
            'importedFrom': MARKER,
            'createdAt': when,
            'updatedAt': when,
        })

    conv = {
        '_id': ObjectId(),
        'conversationId': chat_id,
        'user': mongo_user_id,
        'title': title or 'Conversa importada',
        'endpoint': ENDPOINT,
        'endpointType': 'custom',
        'model': conv_model,
        'messages': [d['_id'] for d in docs],
        'isArchived': bool(archived),
        'files': [],
        'tags': [],
        '_meiliIndex': False,
        'importedFrom': MARKER,
        'createdAt': dt(created),
        'updatedAt': dt(updated),
    }
    return (conv, docs), None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--pilot')
    ap.add_argument('--run', action='store_true')
    args = ap.parse_args()
    if not (args.dry_run or args.pilot or args.run):
        ap.error('escolha --dry-run, --pilot <chat_id> ou --run')

    sq = sqlite3.connect(f'{SCRATCH}/webui.db')
    mongo = MongoClient(MONGO, serverSelectionTimeoutMS=8000)
    db = mongo.get_default_database()

    users = {u['email']: str(u['_id']) for u in db.users.find({}, {'email': 1})}
    existing = {c['conversationId'] for c in db.conversations.find(
        {'importedFrom': MARKER}, {'conversationId': 1})}

    rows = load_chats(sq, args.pilot)
    stats = {'migrado': 0, 'msgs': 0, 'ja_existia': 0, 'sem_usuario': {}, 'erro': 0}
    for row in rows:
        email = row[7]
        if email not in users:
            stats['sem_usuario'][email] = stats['sem_usuario'].get(email, 0) + 1
            continue
        if row[0] in existing:
            stats['ja_existia'] += 1
            continue
        try:
            result, err = convert(row, users[email])
        except Exception as e:
            print(f'ERRO {row[0]} ({email}): {e}', file=sys.stderr)
            stats['erro'] += 1
            continue
        if err:
            stats['erro'] += 1
            continue
        conv, docs = result
        if not args.dry_run:
            try:
                if docs:
                    db.messages.insert_many(docs)
                db.conversations.insert_one(conv)
            except Exception as e:
                db.messages.delete_many({'conversationId': conv['conversationId'],
                                         'importedFrom': MARKER})
                db.conversations.delete_many({'conversationId': conv['conversationId'],
                                              'importedFrom': MARKER})
                print(f"ERRO insert {conv['conversationId']} ({email}): {e}", file=sys.stderr)
                stats['erro'] += 1
                continue
        stats['migrado'] += 1
        stats['msgs'] += len(docs)

    print(f"chats migrados: {stats['migrado']} | mensagens: {stats['msgs']} | "
          f"pulados (já existiam): {stats['ja_existia']} | erros: {stats['erro']}")
    if stats['sem_usuario']:
        print('sem usuário no AiHub (ficam pra próxima rodada):')
        for email, n in sorted(stats['sem_usuario'].items(), key=lambda x: -x[1]):
            print(f'  {n:4d}  {email}')
    if args.dry_run:
        print('(dry-run: nada foi escrito)')


if __name__ == '__main__':
    main()
