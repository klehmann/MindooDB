import {
  BaseMindooTenantFactory,
  InMemoryContentAddressedStoreFactory,
  createCryptoAdapter,
} from "mindoodb";

async function main() {
  const storeFactory = new InMemoryContentAddressedStoreFactory();
  const factory = new BaseMindooTenantFactory(storeFactory, createCryptoAdapter());

  const { tenant } = await factory.createTenant({
    tenantId: "node-todo-tenant",
    adminName: "CN=admin/O=demo",
    adminPassword: "admin-password",
    userName: "CN=node-todo-user/O=demo",
    userPassword: "user-password",
  });

  const db = await tenant.openDB("todos");

  const todo = await db.createDocument();
  await db.changeDoc(todo, async (d) => {
    const data = d.getData();
    data.title = "Buy milk";
    data.done = false;
  });

  const todoIds = await db.getAllDocumentIds();
  const loadedTodo = await db.getDocument(todoIds[0]);
  console.log("Loaded todo:", loadedTodo.getData());
}

main().catch((err) => {
  console.error("Example failed:", err);
  process.exit(1);
});
