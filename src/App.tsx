import { useTranslation } from "react-i18next";

import { LanguageSwitcher } from "./components/LanguageSwitcher";
import "./App.css";

function App() {
  const { t } = useTranslation();

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="app-identity">
          <h1>{t("app.name")}</h1>
          <p className="app-tagline">{t("app.tagline")}</p>
        </div>
        <LanguageSwitcher />
      </header>

      <section className="scaffold-card">
        <h2>{t("scaffold.title")}</h2>
        <ul>
          <li>{t("scaffold.contract")}</li>
          <li>{t("scaffold.i18n")}</li>
          <li>{t("scaffold.nextTicket", { issue: 6 })}</li>
        </ul>
      </section>
    </main>
  );
}

export default App;
