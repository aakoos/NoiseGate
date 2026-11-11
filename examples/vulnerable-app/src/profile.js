const axios = require('axios');

const client = axios.create({ baseURL: process.env.PROFILE_API || 'https://profiles.example.com' });

async function fetchProfile(user) {
  const { data } = await client.get(`/users/${encodeURIComponent(user)}`);
  return data;
}

module.exports = { fetchProfile };
