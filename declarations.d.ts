declare module 'nodejs-mobile-react-native' {
  const nodejs: {
    start: (script: string) => void;
    channel: {
      addListener: (event: string, cb: (msg: any) => void) => { remove?: () => void };
      send: (msg: any) => void;
    };
  };
  export default nodejs;
}
