/** The same board opened twice, for someone who is alone. Each half is the real page with its own connection: what's drawn
 *  on one side goes to the server and comes back on the other. */
export function SideBySide({ id }: { id: string }) {
  return (
    <main className="side-by-side">
      <p>
        Two people on the same board, and you’re both. Draw on one side and watch the other.{" "}
        <a href={`/r/${id}`}>Continue on one board</a>
      </p>
      {["Left", "Right"].map((name) => (
        <iframe key={name} src={`/r/${id}#as=${name}`} title={`The board as ${name}`} allow="clipboard-write" />
      ))}
    </main>
  );
}
