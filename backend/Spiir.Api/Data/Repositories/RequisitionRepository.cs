using Dapper;
using Spiir.Api.Domain.Entities;

namespace Spiir.Api.Data.Repositories;

public class RequisitionRepository(IDbConnectionFactory connectionFactory)
{
    public async Task InsertAsync(Requisition requisition, CancellationToken ct = default)
    {
        using var conn = await connectionFactory.CreateOpenConnectionAsync(ct);
        await conn.ExecuteAsync(
            """
            INSERT INTO Requisitions
                (Id, UserId, Reference, AspspName, AspspCountry, Status, CreatedAt, UpdatedAt)
            VALUES
                (@Id, @UserId, @Reference, @AspspName, @AspspCountry, @Status, @CreatedAt, @UpdatedAt)
            """,
            requisition);
    }

    public async Task<Requisition?> GetPendingByReferenceAsync(Guid userId, string reference, CancellationToken ct = default)
    {
        using var conn = await connectionFactory.CreateOpenConnectionAsync(ct);
        return await conn.QuerySingleOrDefaultAsync<Requisition>(
            """
            SELECT Id, UserId, Reference, AspspName, AspspCountry, Status, CreatedAt, UpdatedAt
            FROM Requisitions
            WHERE UserId = @userId AND Reference = @reference AND Status = @pending
            """,
            new { userId, reference, pending = (int)RequisitionStatus.Pending });
    }

    public async Task UpdateStatusAsync(Guid id, RequisitionStatus status, DateTime updatedAt, CancellationToken ct = default)
    {
        using var conn = await connectionFactory.CreateOpenConnectionAsync(ct);
        await conn.ExecuteAsync(
            "UPDATE Requisitions SET Status = @status, UpdatedAt = @updatedAt WHERE Id = @id",
            new { id, status = (int)status, updatedAt });
    }

    /// <summary>
    /// Records a finalized connection: Linked, with the session that carries access and when that
    /// access lapses.
    /// </summary>
    public async Task MarkLinkedAsync(
        Guid id,
        string sessionId,
        DateTime consentExpiresAt,
        DateTime updatedAt,
        CancellationToken ct = default)
    {
        using var conn = await connectionFactory.CreateOpenConnectionAsync(ct);
        await conn.ExecuteAsync(
            """
            UPDATE Requisitions
            SET Status = @status, SessionId = @sessionId,
                ConsentExpiresAt = @consentExpiresAt, UpdatedAt = @updatedAt
            WHERE Id = @id
            """,
            new { id, status = (int)RequisitionStatus.Linked, sessionId, consentExpiresAt, updatedAt });
    }

    /// <summary>
    /// Marks a connection expired because the bank refused a read. Scoped by userId, like every
    /// other tenant-touching method here.
    /// </summary>
    /// <remarks>
    /// Only ever moves a Linked connection to Expired, so this can be called from the middle of a
    /// sync without overwriting a Pending or Failed connection, and without rewriting UpdatedAt
    /// every time an already-expired connection is retried.
    /// </remarks>
    public async Task<bool> MarkExpiredAsync(Guid userId, Guid id, DateTime updatedAt, CancellationToken ct = default)
    {
        using var conn = await connectionFactory.CreateOpenConnectionAsync(ct);
        var rows = await conn.ExecuteAsync(
            """
            UPDATE Requisitions
            SET Status = @expired, UpdatedAt = @updatedAt
            WHERE Id = @id AND UserId = @userId AND Status = @linked
            """,
            new
            {
                id,
                userId,
                updatedAt,
                expired = (int)RequisitionStatus.Expired,
                linked = (int)RequisitionStatus.Linked,
            });
        return rows > 0;
    }
}
