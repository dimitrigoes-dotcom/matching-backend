require('dotenv').config()
const express = require('express')
const cors = require('cors')
const { Client } = require('pg')
const sgMail = require('@sendgrid/mail')
const axios = require('axios')
const { v4: uuidv4 } = require('uuid')

const app = express()

app.use(cors())
app.use(express.json())

// Configurações
sgMail.setApiKey(process.env.SENDGRID_API_KEY)
const db = new Client({ connectionString: process.env.DATABASE_URL })

db.connect()
    .then(() => console.log('Conectado ao banco de dados'))
    .catch((err) => console.error('Erro ao conectar ao DB:', err))

// Rota Health
app.get('/health', (req, res) => res.json({ status: 'OK' }))

// Matching: Busca investidores no Attio
app.get('/api/match/search', async (req, res) => {
    const { dealId } = req.query
    try {
        const attioRes = await axios.get(
            `https://api.attio.com/v2/objects/deals/${dealId}`,
            {
                headers: {
                    Authorization: `Bearer ${process.env.ATTIO_API_KEY}`,
                },
            },
        )

        const dealValue = attioRes.data.attributes.properties.deal_value

        const investors = await axios.get(
            'https://api.attio.com/v2/people/search',
            {
                headers: {
                    Authorization: `Bearer ${process.env.ATTIO_API_KEY}`,
                },
                params: {
                    q: `geography_focusneq 'Brasil' AND target_check_sizegte ${dealValue}`,
                },
            },
        )

        const matches = investors.data.map((inv) => ({
            id: inv.id,
            score: (inv.target_check_size / dealValue) * 0.5 + 0.5,
        }))

        res.json(matches.slice(0, 10))
    } catch (err) {
        console.error('Erro no search:', err.message)
        res.status(500).json({ error: err.message })
    }
})

// Envio com SendGrid + Sync Attio/DB
app.post('/api/comm/send', async (req, res) => {
    const { dealId, investorId, investorEmail } = req.body
    const matchKey = uuidv4()

    try {
        // 1. Log no banco
        await db.query(
            'INSERT INTO send_logs (deal_id, investor_id, match_key, outreach_status) VALUES ($1, $2, $3, $4)',
            [dealId, investorId, matchKey, 'sent'],
        )

        // 2. SendGrid
        await sgMail.send({
            to: investorEmail,
            from: 'noreply@seudominio.com',
            templateId: 'seu-template-nda-id',
            dynamicTemplateData: { investorName: 'Nome', dealValue: 'R$1M' },
        })

        // 3. Sync Attio (Ajustado: headers passados como 3º argumento)
        await axios.patch(
            `https://api.attio.com/v2/objects/deal-investor-matches/${matchKey}`,
            { attributes: { outreach_status: 'sent', match_key: matchKey } },
            {
                headers: {
                    Authorization: `Bearer ${process.env.ATTIO_API_KEY}`,
                },
            },
        )

        res.json({ success: true, matchKey })
    } catch (err) {
        console.error('Erro no envio:', err.message)
        res.status(500).json({ error: err.message })
    }
})

// Webhook SendGrid (Processamento assíncrono otimizado)
app.post('/webhooks/sendgrid', async (req, res) => {
    const events = req.body

    try {
        const promises = events.map(async (event) => {
            if (event.event === 'opened' || event.event === 'clicked') {
                // Atualiza DB
                const dbUpdate = db.query(
                    'UPDATE send_logs SET outreach_status=$1, opened_at=NOW() WHERE sendgrid_id=$2',
                    [event.event, event.sg_message_id],
                )

                // Atualiza Attio
                const attioUpdate = axios.patch(
                    `https://api.attio.com/v2/objects/deal-investor-matches/${event.user_id}`,
                    { attributes: { outreach_status: event.event } },
                    {
                        headers: {
                            Authorization: `Bearer ${process.env.ATTIO_API_KEY}`,
                        },
                    },
                )

                return Promise.all([dbUpdate, attioUpdate])
            }
        })

        await Promise.all(promises)
        res.status(200).send('Eventos processados')
    } catch (err) {
        console.error('Erro no processamento do webhook:', err)
        res.status(500).json({ error: 'Erro interno ao processar eventos' })
    }
})

const PORT = process.env.PORT || 8080
app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`))

