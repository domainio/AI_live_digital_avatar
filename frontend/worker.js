export default {
    async fetch(request, env) {
        console.log(JSON.stringify({
            method: request.method,
            url: request.url,
            userAgent: request.headers.get('user-agent'),
        }));

        return env.ASSETS.fetch(request);
    },
};
