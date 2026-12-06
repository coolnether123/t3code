# Fork migration histories

Before V2, the importer recognizes the shipped Windows fork ending in `PromptWordIndex` and the
Mac fork ending in `ApprovalResponseDeliveries`. Their original entries 41 through 55 are
retained in `t3_fork_migration_history`, and upstream prerequisites run before V2's foundation.
Worker and approval-delivery tables retain their data. Mixed profiles and later unknown fork
migrations stop the upgrade in a transaction without changing the ledger.
