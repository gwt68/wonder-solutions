require('dotenv').config();
const express = require('express');
const cors = require('cors');

const voiceRoutes = require('./routes/voice');
const contactsRoutes = require('./routes/contacts');
const groupsRoutes = require('./routes/groups');
const messagesRoutes = require('./routes/messages');
const settingsRoutes = require('./routes/settings');
const { router: authRoutes } = require('./routes/auth');
const { router: sendsRoutes, processDueSends } = require('./routes/sends');
const publicRoutes = require('./routes/public');
const { router: webhooksRoutes, retryMissingCosts } = require('./routes/webhooks');
const usersRoutes = require('./routes/users');
const trustedPhonesRoutes = require('./routes/trustedPhones');
const signupRoutes = require('./routes/signup');

const app = express();
app.use(cors());
// Keep the untouched bytes of each request. Telnyx signs the exact body it
// sent, so a signature can only be checked against the raw text, not against
// the object the parser produces from it.
const keepRawBody = (req, res, buf) => { req.rawBody = buf; };
app.use(express.urlencoded({ extended: false, verify: keepRawBody })); // Twilio posts form-encoded data
app.use(express.json({ limit: '25mb', verify: keepRawBody }));

app.use('/voice', voiceRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/contacts', contactsRoutes);
app.use('/api/groups', groupsRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/sends', sendsRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/trusted-phones', trustedPhonesRoutes);
app.use('/api/signup', signupRoutes);
app.use('/api/account', require('./routes/account'));
app.use('/webhooks', webhooksRoutes);
app.use('/api/call-ins', require('./routes/callins'));
app.use('/api/conferences', require('./routes/conferences'));
app.use('/api/conference-codes', require('./routes/conferenceCodes'));
app.use('/texml', require('./routes/texml'));
app.use('/webhooks', require('./routes/telnyxWebhooks'));

app.get('/', (req, res) => res.send('Wonder Solutions backend is running.'));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Server listening on port ${PORT}`));

// Check every minute for scheduled sends whose time has come
setInterval(processDueSends, 60 * 1000);
setInterval(retryMissingCosts, 5 * 60 * 1000); // catch up on prices Twilio hadn't finalized yet
setInterval(require('./routes/voice').dropStaleHolds, 60 * 1000); // hang up callers left on conference hold

