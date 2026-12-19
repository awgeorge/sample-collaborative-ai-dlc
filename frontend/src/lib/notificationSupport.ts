// The notification API and the personal event channel ship together on AWS.
// Azure Web PubSub negotiates intent channels only.
export const supportsNotifications = () =>
  (import.meta.env.VITE_REALTIME_PROVIDER ?? 'aws') === 'aws' &&
  (import.meta.env.VITE_AUTH_PROVIDER || 'cognito') === 'cognito';
