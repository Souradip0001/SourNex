import crypto from 'node:crypto';
import {
    applyCorsHeaders,
    ensureSchema,
    getAuthenticatedUser,
    getBaseUrl,
    getSql,
    isCsrfSafe,
    isOriginAllowed
} from './_lib.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
    applyCorsHeaders(req, res, 'GET, POST, DELETE, OPTIONS');

    if (req.headers.origin && !isOriginAllowed(req)) {
        return res.status(403).json({ error: 'Origin not allowed.' });
    }
    if (req.method === 'OPTIONS') return res.status(200).end();

    if ((req.method === 'POST' || req.method === 'DELETE') && !isCsrfSafe(req)) {
        return res.status(403).json({ error: 'Cross-site request blocked.' });
    }

    const sql = getSql();
    if (!sql) {
        return res.status(503).json({ error: 'Database not configured yet.' });
    }

    try {
        await ensureSchema(sql);
        const user = await getAuthenticatedUser(req, sql);
        if (!user) {
            return res.status(401).json({ error: 'Sign in required to access saved chats.' });
        }

        const baseUrl = getBaseUrl(req);
        const urlObj = new URL(req.url, baseUrl);

        if (req.method === 'GET') {
            const convId = (urlObj.searchParams.get('id') || '').trim();
            if (convId) {
                if (!UUID_RE.test(convId)) {
                    return res.status(400).json({ error: 'Invalid chat id.' });
                }
                const convRows = await sql`
                    SELECT id, title, active_model, compressed_memory, is_compressed, last_responded_model, created_at, updated_at
                    FROM snx_conversations
                    WHERE id = ${convId} AND user_id = ${user.id}
                    LIMIT 1
                `;
                if (convRows.length === 0) {
                    return res.status(404).json({ error: 'Saved chat not found.' });
                }
                const messages = await sql`
                    SELECT id, role, model_id, model_name, model_short, content, layer_num, created_at
                    FROM snx_messages
                    WHERE conversation_id = ${convId} AND user_id = ${user.id}
                    ORDER BY created_at ASC
                `;
                return res.status(200).json({ conversation: convRows[0], messages });
            }

            const conversations = await sql`
                SELECT c.id, c.title, c.active_model, c.updated_at,
                       (SELECT COUNT(*)::int FROM snx_messages m WHERE m.conversation_id = c.id) AS message_count
                FROM snx_conversations c
                WHERE c.user_id = ${user.id}
                ORDER BY c.updated_at DESC
                LIMIT 50
            `;
            return res.status(200).json({ conversations });
        }

        if (req.method === 'POST') {
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).json({ error: 'Invalid JSON request body.' });
            }

            const { action } = req.body;

            if (action === 'save_turn') {
                if (typeof req.body.userPrompt !== 'string' || typeof req.body.assistantReply !== 'string') {
                    return res.status(400).json({ error: 'userPrompt and assistantReply must be strings.' });
                }

                const rawConvId = typeof req.body.conversationId === 'string' ? req.body.conversationId.trim() : '';
                const userPrompt = req.body.userPrompt.trim().slice(0, 20000);
                const assistantReply = req.body.assistantReply.trim().slice(0, 100000);
                const modelId = typeof req.body.modelId === 'string' ? req.body.modelId.trim().slice(0, 120) : '';
                const modelName = typeof req.body.modelName === 'string' && req.body.modelName.trim()
                    ? req.body.modelName.trim().slice(0, 80)
                    : 'SourNex AI';
                const modelShort = typeof req.body.modelShort === 'string' && req.body.modelShort.trim()
                    ? req.body.modelShort.trim().slice(0, 6)
                    : 'AI';
                const layerNum = Number.isInteger(Number(req.body.layerNum)) && Number(req.body.layerNum) > 0
                    ? Number(req.body.layerNum)
                    : 1;
                const compressedMemory = typeof req.body.compressedMemory === 'string'
                    ? req.body.compressedMemory.slice(-60000)
                    : '';
                const isCompressed = Boolean(req.body.isCompressed);

                if (!userPrompt || !assistantReply) {
                    return res.status(400).json({ error: 'Both userPrompt and assistantReply are required.' });
                }

                let convId = UUID_RE.test(rawConvId) ? rawConvId : '';
                let title = userPrompt.replace(/\s+/g, ' ').slice(0, 56);
                if (userPrompt.length > 56) title += '...';

                if (convId) {
                    const existing = await sql`
                        SELECT id, title FROM snx_conversations WHERE id = ${convId} AND user_id = ${user.id} LIMIT 1
                    `;
                    if (existing.length === 0) {
                        convId = '';
                    } else {
                        title = existing[0].title;
                    }
                }

                if (!convId) {
                    convId = crypto.randomUUID();
                    await sql`
                        INSERT INTO snx_conversations (id, user_id, title, active_model, compressed_memory, is_compressed, last_responded_model)
                        VALUES (${convId}, ${user.id}, ${title}, ${modelId}, ${compressedMemory}, ${isCompressed}, ${modelId})
                    `;
                } else {
                    await sql`
                        UPDATE snx_conversations
                        SET active_model = ${modelId},
                            compressed_memory = ${compressedMemory},
                            is_compressed = ${isCompressed},
                            last_responded_model = ${modelId},
                            updated_at = NOW()
                        WHERE id = ${convId} AND user_id = ${user.id}
                    `;
                }

                const now = Date.now();
                const userMsgTime = new Date(now).toISOString();
                const assistantMsgTime = new Date(now + 2).toISOString();

                await sql`
                    INSERT INTO snx_messages (id, conversation_id, user_id, role, content, created_at)
                    VALUES (${crypto.randomUUID()}, ${convId}, ${user.id}, 'user', ${userPrompt}, ${userMsgTime})
                `;
                await sql`
                    INSERT INTO snx_messages (id, conversation_id, user_id, role, model_id, model_name, model_short, content, layer_num, created_at)
                    VALUES (${crypto.randomUUID()}, ${convId}, ${user.id}, 'assistant', ${modelId}, ${modelName}, ${modelShort}, ${assistantReply}, ${layerNum}, ${assistantMsgTime})
                `;

                return res.status(200).json({
                    conversation: { id: convId, title, updated_at: assistantMsgTime }
                });
            }

            if (action === 'update_context') {
                const convId = typeof req.body.conversationId === 'string' ? req.body.conversationId.trim() : '';
                if (!UUID_RE.test(convId)) return res.status(400).json({ error: 'Valid conversationId is required.' });

                const compressedMemory = typeof req.body.compressedMemory === 'string' ? req.body.compressedMemory.slice(-60000) : '';
                const isCompressed = Boolean(req.body.isCompressed);
                const activeModel = typeof req.body.activeModel === 'string' ? req.body.activeModel.trim().slice(0, 120) : null;

                await sql`
                    UPDATE snx_conversations
                    SET compressed_memory = ${compressedMemory},
                        is_compressed = ${isCompressed},
                        active_model = COALESCE(${activeModel}, active_model),
                        updated_at = NOW()
                    WHERE id = ${convId} AND user_id = ${user.id}
                `;
                return res.status(200).json({ ok: true });
            }

            if (action === 'rename') {
                const convId = typeof req.body.conversationId === 'string' ? req.body.conversationId.trim() : '';
                const title = typeof req.body.title === 'string' ? req.body.title.trim().slice(0, 80) : '';
                if (!UUID_RE.test(convId) || !title) {
                    return res.status(400).json({ error: 'Valid conversationId and title are required.' });
                }
                await sql`
                    UPDATE snx_conversations SET title = ${title}, updated_at = NOW()
                    WHERE id = ${convId} AND user_id = ${user.id}
                `;
                return res.status(200).json({ ok: true, title });
            }

            return res.status(400).json({ error: 'Unknown POST chat action.' });
        }

        if (req.method === 'DELETE') {
            const convId = (urlObj.searchParams.get('id') || '').trim();
            if (!UUID_RE.test(convId)) {
                return res.status(400).json({ error: 'Valid chat id is required.' });
            }
            await sql`DELETE FROM snx_conversations WHERE id = ${convId} AND user_id = ${user.id}`;
            return res.status(200).json({ ok: true });
        }

        return res.status(405).json({ error: 'Method not allowed' });
    } catch (err) {
        console.error('[SourNex Chats API Error]:', err);
        return res.status(500).json({ error: 'Chat history server error. Please try again.' });
    }
}
