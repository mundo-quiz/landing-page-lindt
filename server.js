require('dotenv').config();

const express = require('express');
const path = require('path');

const app = express();

const PORT = process.env.PORT || 3000;
const ONEPAY_BASE_URL = 'https://onepayhub.one/api/v1';

// CORS
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Client-ID');

    if (req.method === 'OPTIONS') {
        return res.status(200).json({});
    }

    next();
});

// JSON parser
app.use(express.json());

// Erro de JSON malformado
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        console.error('[BODY] JSON inválido:', err.message);
        return res.status(400).json({
            success: false,
            message: 'JSON inválido enviado ao servidor.'
        });
    }

    next();
});

// Arquivos estáticos
app.use(express.static(path.join(__dirname, 'public')));

// Helpers
function onlyDigits(value = '') {
    return String(value).replace(/\D/g, '');
}

function getDocumentType(documentNumber = '') {
    const digits = onlyDigits(documentNumber);

    if (digits.length === 11) return 'CPF';
    if (digits.length === 14) return 'CNPJ';

    return null;
}

function buildExternalId() {
    return `premio_${Date.now()}`;
}

function safeJsonParse(text = '') {
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        return null;
    }
}

// Health check
app.get('/api/health', (req, res) => {
    return res.json({
        success: true,
        message: 'Servidor ativo.'
    });
});

// Criar PIX
app.post('/api/criar-pix', async (req, res) => {
    console.log('---------------------------------------------------');
    console.log('[API] Nova requisição para gerar Pix recebida.');

    try {
        const {
            name,
            email,
            phone,
            document,
            zipcode,
            street,
            number,
            complement,
            neighborhood,
            city,
            state,
            score
        } = req.body || {};

        if (!name || !email || !phone || !document) {
            return res.status(400).json({
                success: false,
                message: 'Nome, e-mail, telefone e CPF/CNPJ são obrigatórios.'
            });
        }

        if (!process.env.ONEPAY_TOKEN || !process.env.ONEPAY_CLIENT_ID) {
            return res.status(500).json({
                success: false,
                message: 'ONEPAY_TOKEN e/ou ONEPAY_CLIENT_ID não configurados no .env.'
            });
        }

        const cleanPhone = onlyDigits(phone);
        const cleanDocument = onlyDigits(document);
        const documentType = getDocumentType(cleanDocument);

        if (!documentType) {
            return res.status(400).json({
                success: false,
                message: 'CPF/CNPJ inválido.'
            });
        }

        if (cleanPhone.length < 10 || cleanPhone.length > 11) {
            return res.status(400).json({
                success: false,
                message: 'Telefone inválido. Informe DDD + número.'
            });
        }

        const externalId = buildExternalId();

        // Valor em centavos: R$ 24,99
        const amountInCents = 2499;

        const payload = {
            paymentMethod: 'PIX',
            amount: amountInCents,
            externalId,
            customer: {
                name: String(name).trim(),
                email: String(email).trim(),
                phone: cleanPhone,
                document: {
                    number: cleanDocument,
                    type: documentType
                }
            },
            items: [
                {
                    title: 'Taxa de envio do prêmio',
                    unitPrice: amountInCents,
                    quantity: 1
                }
            ],
            description: 'Taxa de envio do prêmio',
            pix: {
                expiresInDays: 1,
                additionalInfo: `Score do quiz: ${score ?? 0}`
            },
            metadata: {
                zipcode: zipcode || '',
                street: street || '',
                number: number || '',
                complement: complement || '',
                neighborhood: neighborhood || '',
                city: city || '',
                state: state || ''
            }
        };

        if (process.env.ONEPAY_POSTBACK_URL) {
            payload.postbackUrl = process.env.ONEPAY_POSTBACK_URL;
        }

        console.log('[OnePay] Enviando requisição para:', `${ONEPAY_BASE_URL}/payments/pix`);
        console.log('[OnePay] Payload:', JSON.stringify(payload, null, 2));

        const response = await fetch(`${ONEPAY_BASE_URL}/payments/pix`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-Client-ID': process.env.ONEPAY_CLIENT_ID,
                'Authorization': `Bearer ${process.env.ONEPAY_TOKEN}`
            },
            body: JSON.stringify(payload)
        });

        const rawText = await response.text();
        const data = safeJsonParse(rawText);

        console.log('[OnePay] Status:', response.status, response.statusText);
        console.log('[OnePay] Resposta bruta:', rawText);

        if (!data) {
            return res.status(502).json({
                success: false,
                message: 'A OnePay retornou uma resposta inválida.',
                raw: rawText
            });
        }

        if (!response.ok || data.success === false) {
            return res.status(response.status || 400).json({
                success: false,
                message: data.message || 'Erro ao criar cobrança Pix na OnePay.',
                raw: data
            });
        }

        const apiData = data.data || {};

        return res.status(201).json({
            success: true,
            transactionId: apiData.transaction_uuid || null,
            externalId: apiData.externalId || externalId,
            status: apiData.status || 'pending',
            amount: apiData.amount || 24.99,
            fee: apiData.fee || null,
            amountNet: apiData.amount_net || null,
            pixCode: apiData.pix_code || apiData.qr_code || apiData.pix_key || '',
            qrCodeText: apiData.qr_code || apiData.pix_code || apiData.pix_key || '',
            pixKey: apiData.pix_key || '',
            expiresAt: apiData.expires_at || null,
            expiresInSeconds: apiData.expires_in_seconds || null,
            raw: data
        });
    } catch (error) {
        console.error('[API] Erro interno:', error);

        return res.status(500).json({
            success: false,
            message: 'Erro interno no servidor.',
            error: error.message
        });
    }
});

// Webhook
app.post('/api/onepay/webhook', (req, res) => {
    console.log('[Webhook OnePay] Recebido:', req.body);
    return res.json({ received: true });
});

// SPA fallback
app.get(/.*/, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Tratador global
app.use((err, req, res, next) => {
    console.error('[Global] Erro não tratado:', err);
    res.status(500).json({
        success: false,
        message: 'Erro crítico no servidor.',
        error: err.message
    });
});

app.listen(process.env.PORT || 3000, '0.0.0.0', () => {
    console.log(`Servidor rodando na porta ${process.env.PORT || 3000}`);
});
