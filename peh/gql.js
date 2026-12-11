export async function gql(apiUrl, jwt, query, variables) {
  const res = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors?.some(e => e.extensions?.code === 'UNAUTHENTICATED')) {
    // Session expired or invalid: sign in again.
    localStorage.setItem('jwt', '');
    window.location = '/peh/login';
  }
  if (json.errors) throw new Error(json.errors[0]?.message || 'GraphQL error');
  return json.data;
}
