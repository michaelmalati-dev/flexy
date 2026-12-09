import { useEffect, useState } from "react";
import { ApiError, customers, type Customer, type CustomerDetail, type Me } from "./api";
import { People } from "./AccessScreen";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");

export function CustomersScreen({ me }: { me: Me }) {
  const [list, setList] = useState<Customer[] | null>(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  useEffect(() => { customers.list().then(setList).catch((e) => setError(message(e))); }, []);

  if (openId) return <CustomerPage me={me} id={openId} onBack={() => setOpenId(null)} />;
  const shown = (list ?? []).filter((c) => c.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <>
      <h1>Customers</h1>
      <p className="muted">The companies Taper works for. Open one to see its contacts, addresses and portal logins.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {list === null && !error ? <p className="muted">Loading…</p> : (
        <div className="stack">
          <label className="field"><span className="sr">Search customers</span>
            <input type="search" placeholder="Search customers" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
          <table>
            <thead><tr><th>Company</th><th>Email</th><th>Terms</th><th>Contacts</th><th>Portal logins</th></tr></thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id}>
                  <td><button className="link" onClick={() => setOpenId(c.id)}>{c.name}</button></td>
                  <td>{c.email ?? <span className="muted">—</span>}</td>
                  <td>Net {c.termsDays}</td>
                  <td>{c.contacts}</td>
                  <td>{c.activeLogins} active{c.logins > c.activeLogins && <span className="muted"> of {c.logins}</span>}</td>
                </tr>
              ))}
              {shown.length === 0 && <tr><td colSpan={5} className="muted">No customers found.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function CustomerPage({ me, id, onBack }: { me: Me; id: string; onBack: () => void }) {
  const [c, setC] = useState<CustomerDetail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { customers.get(id).then(setC).catch((e) => setError(message(e))); }, [id]);

  return (
    <>
      <p><button className="link" onClick={onBack}>← All customers</button></p>
      {error && <p role="alert" className="error">{error}</p>}
      {!c && !error && <p className="muted">Loading…</p>}
      {c && (
        <div className="stack">
          <h1>{c.name}</h1>
          <p className="muted">
            Net {c.termsDays} terms{c.email ? ` · ${c.email}` : ""}{c.taxId ? ` · Tax ID ${c.taxId}` : ""}
          </p>

          <h2>Contacts</h2>
          <table>
            <thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>For</th></tr></thead>
            <tbody>
              {c.contactList.map((p) => (
                <tr key={p.id}><td>{p.name}</td><td>{p.email ?? "—"}</td><td>{p.phone ?? "—"}</td><td>{p.roles.join(", ") || "—"}</td></tr>
              ))}
              {c.contactList.length === 0 && <tr><td colSpan={4} className="muted">No contacts yet.</td></tr>}
            </tbody>
          </table>

          <h2>Addresses</h2>
          <table>
            <thead><tr><th>Kind</th><th>Address</th></tr></thead>
            <tbody>
              {c.addresses.map((a) => (
                <tr key={a.id}>
                  <td>{a.kind}{a.label ? ` (${a.label})` : ""}{a.isDefault && <span className="badge active">default</span>}</td>
                  <td>{[...a.lines, [a.city, a.region, a.postalCode].filter(Boolean).join(" "), a.country].filter(Boolean).join(", ")}</td>
                </tr>
              ))}
              {c.addresses.length === 0 && <tr><td colSpan={2} className="muted">No addresses yet.</td></tr>}
            </tbody>
          </table>

          {me.can.includes("access:manage") && (
            <>
              <h2>Portal logins</h2>
              <People me={me} mode="client" companyId={c.id} />
            </>
          )}
        </div>
      )}
    </>
  );
}
