// Which hub the panel talks to. Both keys are publishable ones, safe to ship: what a person may see
// is decided by the database's own rules after they sign in.
// Opened from this computer it uses the local test hub; add ?live to use the real one.
window.HELM = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !new URLSearchParams(location.search).has('live')
  ? { url: 'http://127.0.0.1:59321', key: 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH', local: true }
  : { url: 'https://teiiutnyemxydwrcakyj.supabase.co', key: 'sb_publishable_PQgUlhchg1bzg6xhAzNZvg_HVIAaeH3', local: false };
