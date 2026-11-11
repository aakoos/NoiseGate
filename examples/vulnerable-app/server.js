// Demo server for NoiseGate. The dependencies are old on purpose: do not deploy this.
const express = require('express');
const { requireAuth } = require('./src/auth');
const { renderGreeting } = require('./src/greeting');
const { fetchProfile } = require('./src/profile');

const app = express();
app.use(express.json());

app.get('/greeting', (req, res) => {
  res.send(renderGreeting(req.query.template, { name: req.query.name }));
});

app.get('/profile/:user', requireAuth, async (req, res) => {
  res.json(await fetchProfile(req.params.user));
});

app.listen(process.env.PORT || 3000);
