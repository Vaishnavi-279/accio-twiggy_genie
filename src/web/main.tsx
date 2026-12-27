import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/figtree";
import "./styles.css";
import { api, type Profile } from "./api.ts";
import { AuthPage } from "./Account.tsx";
import { ChatPage } from "./Chat.tsx";

function App() {
  const [user, setUser] = useState<Profile | null | undefined>(undefined);
  useEffect(() => { api<Profile>("/me").then(setUser, () => setUser(null)); }, []);
  if (user === undefined) return null;
  return user ? <ChatPage user={user} setUser={setUser} /> : <AuthPage onDone={setUser} />;
}
createRoot(document.getElementById("root")!).render(<App />);
