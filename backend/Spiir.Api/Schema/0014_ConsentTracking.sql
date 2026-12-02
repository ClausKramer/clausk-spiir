-- Consent expiry, so a lapsed bank connection is visible instead of guessed at.
--
-- A PSD2 consent is granted for a fixed window (this app asks for 90 days in
-- StartAuthorizationAsync) and the bank then refuses every read. Nothing recorded that: the
-- consent's valid_until was never stored, the session id returned by POST /sessions was thrown
-- away, and RequisitionStatus.Expired existed in the enum without a single line of code ever
-- assigning it. A sync against an expired consent therefore failed per account, was logged, and
-- reported "Synced 0 account(s), added 0 transaction(s)" — indistinguishable from a sync that
-- found nothing new. That silence is the bug; these columns are what makes the difference
-- observable.
ALTER TABLE Requisitions ADD
    -- The session POST /sessions returned. Kept so a connection can be identified against
    -- Enable Banking when diagnosing a refusal, and because a session is the thing that actually
    -- carries access — the account uid alone says nothing about whether it still works.
    SessionId        NVARCHAR(200) NULL,
    -- When access lapses, as the bank reported it at consent time (falling back to the window we
    -- asked for). Nullable: connections made before this script exists have no recorded expiry,
    -- and a guessed date would be worse than an honest absence.
    ConsentExpiresAt DATETIME2     NULL;

-- Which connection an account came in through, so an account can be told what its consent is
-- doing. Nullable for accounts that predate this column.
ALTER TABLE BankAccounts ADD RequisitionId UNIQUEIDENTIFIER NULL;

-- EXEC, so each statement is compiled after the columns above exist rather than when the batch
-- is parsed — the same reason 0005 wraps its constraint and index.
--
-- No ON DELETE CASCADE: Users already cascades into both tables and SQL Server rejects a second
-- cascade path, exactly as in 0007.
EXEC('ALTER TABLE BankAccounts ADD CONSTRAINT FK_BankAccounts_Requisitions
      FOREIGN KEY (RequisitionId) REFERENCES Requisitions (Id)');
EXEC('CREATE INDEX IX_BankAccounts_RequisitionId ON BankAccounts (RequisitionId)');
